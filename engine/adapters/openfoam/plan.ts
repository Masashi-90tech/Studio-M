// ジョブ（JobRequest）→ 計算の計画（格子・モデル・時間の刻み）を決める。ファイルや実行には触れない。

import { resolveProject } from '../../../src/core/auto';
import { getMaterial } from '../../../src/core/materials';
import { rasterize } from '../../../src/core/raster';
import type { JobQuality, JobRequest } from '../../../src/core/engine-protocol';
import type { Project, Raster } from '../../../src/core/types';
import { availableParallelism, cpus } from 'node:os';
import type { CaseSpec, FlowModel, OutletKind } from './dicts';
import { prepareDomain, type FluidDomain } from './mesh';

/** 全セル数の上限（1 コアの OpenFOAM で現実的な時間に収める） */
export const CELLS_MAX = 300_000;
/** 途中経過の書き出しの回数の範囲と、書き出す場の合計セル数（回数 × セル数）の上限 */
const SNAPSHOTS_MIN = 20;
const SNAPSHOTS_MAX = 400;
const SNAPSHOT_CELLS_MAX = 6_000_000;

/** 力の時間変化を取るための書き出し回数。多いほど渦放出の周期が細かく分かるが、ディスクを使う */
export function snapshotCount(flowThroughs: number, fluidCells: number): number {
  const want = Math.round(flowThroughs * 40);
  const byDisk = Math.floor(SNAPSHOT_CELLS_MAX / Math.max(1, fluidCells));
  return Math.max(SNAPSHOTS_MIN, Math.min(SNAPSHOTS_MAX, want, Math.max(SNAPSHOTS_MIN, byDisk)));
}

/** 品質ごとの格子の細かさ（draft = Lite と同じ格子） */
const QUALITY_SCALE: Record<JobQuality, number> = { draft: 1, standard: 1.5, fine: 2 };
/** モデルの自動選択のしきい値（Re） */
export const RE_LAMINAR_MAX = 1000;
export const RE_LES_MAX = 20_000;

/** 圧力の絶対許容誤差の新しい既定。旧設定は 1e-7（dicts.ts の P_TOLERANCE_LEGACY）。1 ステップあたりの p の反復が 2〜3 割減る */
export const P_TOLERANCE_DEFAULT = 1e-6;
/**
 * 最後の圧力の補正（pFinal）の相対許容の既定（層流・LES）。2026-11-30 の Mac の実測（翼型・通り抜け 2 回）で、
 * 0 → 0.01 にすると 242 秒 → 186 秒（約 1.3 倍）になり、抗力・揚力の平均は 4 桁まで同じだった。0 を指定すると従来の厳しい収束に戻る。
 */
export const P_FINAL_REL_TOL_DEFAULT = 0.01;
/**
 * 層流の目標クーラン数の既定（旧設定は 0.7）。1.0 と外側の反復 1 回（PISO）の組み合わせ。
 * 2026-11-30 の Mac の実測で、クーラン数 2 + 外側の反復 3 回は、時間刻みが 2.8 倍大きくなる一方で
 * 1 ステップが 3 倍重くなり、差し引きでほぼ得にならなかった（並列の約 3 倍だけが効いた）。
 * 1 ステップの重さを増やさずに刻みだけを広げられる、1.0 程度までにする。もっと大きくしたいときは maxCo と nOuterCorrectors を指定する。
 */
export const MAXCO_LAMINAR_DEFAULT = 1;
/** LES・RANS（pimpleFoam の LES）の目標クーラン数。LES は上げると精度が落ちやすいので据え置く */
export const MAXCO_DEFAULT = 0.7;
export const MAXCO_MAX = 10;
export const P_TOLERANCE_MIN = 1e-12;
export const P_TOLERANCE_MAX = 1e-3;
export const OUTER_CORRECTORS_MAX = 10;
export const PROCS_MAX = 16;
/** 並列にしても速くならない小さい格子のしきい値（流体セル数）。
 *  1 プロセスあたり 1,000 セルを切ると、通信と分割のコストが計算より大きくなるため、4 プロセスで 5,000 セルを目安にした */
export const PARALLEL_MIN_CELLS = 5000;

export interface FoamOptions {
  model: 'auto' | FlowModel;
  flowThroughs: number;
  /** 流入の乱流強度 [%] */
  turbulenceIntensity: number;
  /** 並列プロセス数（0 = 自動、1 = 並列なし）。省略は 0 */
  procs?: number;
  /** 圧力の絶対許容誤差。省略は P_TOLERANCE_DEFAULT */
  pTolerance?: number;
  /** 最後の圧力の補正の相対許容（0 以上 0.5 以下。0 は従来の厳しい収束。省略は層流・LES で 0.01） */
  pFinalRelTol?: number;
  /** 目標クーラン数。省略はモデルごとの既定 */
  maxCo?: number;
  /** PIMPLE の外側の反復回数。省略は maxCo > 1 なら 3、そうでなければ 1 */
  nOuterCorrectors?: number;
  /** U の出口の条件。省略は inletOutlet */
  outlet?: OutletKind;
}

export interface Plan {
  project: Project;
  raster: Raster;
  domain: FluidDomain;
  spec: CaseSpec;
  options: FoamOptions;
  /** 使うソルバー */
  solver: 'pimpleFoam' | 'simpleFoam';
  /** ResultSet.warnings に足す、格子や条件についての注意 */
  notes: string[];
  rho: number;
  nu: number;
}

const num = (v: unknown, fallback: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);

/**
 * ジョブのオプションを読む。範囲外の値は丸め、丸めたときは notes に利用者向けの説明を足す。
 * procs・maxCo・nOuterCorrectors は 0 = 自動（省略と同じ）。pTolerance は 0 以下なら既定に戻す。
 */
export function readOptions(raw: JobRequest['options'], notes: string[] = []): FoamOptions {
  const model = raw?.model;
  const o: FoamOptions = {
    model: model === 'laminar' || model === 'les' || model === 'rans' ? model : 'auto',
    flowThroughs: Math.min(100, Math.max(0.5, num(raw?.flowThroughs, 2))),
    turbulenceIntensity: Math.min(20, Math.max(0.05, num(raw?.turbulenceIntensity, 1))),
  };

  const procs = raw?.procs;
  if (typeof procs === 'number' && Number.isFinite(procs) && procs !== 0) {
    if (procs < 0) notes.push(`procs が負（${procs}）なので、自動で決めました。`);
    else {
      const v = Math.round(procs);
      if (v > PROCS_MAX) notes.push(`procs（${procs}）が多すぎるため ${PROCS_MAX} にしました。`);
      o.procs = Math.min(PROCS_MAX, Math.max(1, v));
    }
  }

  const pTol = raw?.pTolerance;
  if (typeof pTol === 'number' && Number.isFinite(pTol)) {
    if (pTol <= 0) notes.push(`pTolerance が 0 以下（${pTol}）なので、既定の ${P_TOLERANCE_DEFAULT} にしました。`);
    else {
      o.pTolerance = Math.min(P_TOLERANCE_MAX, Math.max(P_TOLERANCE_MIN, pTol));
      if (o.pTolerance !== pTol) notes.push(`pTolerance（${pTol}）は範囲（${P_TOLERANCE_MIN}〜${P_TOLERANCE_MAX}）の外なので ${o.pTolerance} にしました。`);
    }
  }

  const pRel = raw?.pFinalRelTol;
  if (typeof pRel === 'number' && Number.isFinite(pRel)) {
    // 0 は「従来の厳しい収束（絶対誤差まで必ず下げる）」の明示
    if (pRel < 0) {
      o.pFinalRelTol = 0;
      notes.push(`pFinalRelTol が負（${pRel}）なので、0（絶対誤差まで下げる）にしました。`);
    } else {
      o.pFinalRelTol = Math.min(0.5, pRel);
      if (o.pFinalRelTol !== pRel) notes.push(`pFinalRelTol（${pRel}）が大きすぎるため 0.5 にしました。`);
    }
  }

  const maxCo = raw?.maxCo;
  if (typeof maxCo === 'number' && Number.isFinite(maxCo) && maxCo !== 0) {
    if (maxCo < 0) notes.push(`maxCo が負（${maxCo}）なので、モデルごとの既定を使います。`);
    else {
      o.maxCo = Math.min(MAXCO_MAX, maxCo);
      if (o.maxCo !== maxCo) notes.push(`maxCo（${maxCo}）が大きすぎるため ${MAXCO_MAX} にしました。発散するときは maxCo を下げてください。`);
    }
  }

  const outer = raw?.nOuterCorrectors;
  if (typeof outer === 'number' && Number.isFinite(outer) && outer !== 0) {
    if (outer < 0) notes.push(`nOuterCorrectors が負（${outer}）なので、自動で決めました。`);
    else {
      o.nOuterCorrectors = Math.min(OUTER_CORRECTORS_MAX, Math.max(1, Math.round(outer)));
      if (o.nOuterCorrectors !== outer) notes.push(`nOuterCorrectors（${outer}）は 1〜${OUTER_CORRECTORS_MAX} の整数に丸めて ${o.nOuterCorrectors} にしました。`);
    }
  }

  if (raw?.outlet === 'advective' || raw?.outlet === 'inletOutlet') o.outlet = raw.outlet;
  return o;
}

/**
 * 並列プロセス数を決める。via は実行方式（省略は native）、cpuCount は CPU の論理コア数。
 *  - Docker は 1（コンテナでの mpirun は共有メモリなどの設定が要るので、今回は対象外）
 *  - 明示（2 以上）はそのまま、1 は並列なし
 *  - 自動（0）: 小さい格子は 1、そうでなければ min(4, max(1, floor(コア数 / 2)))。
 *    Apple Silicon は速いコアと省電力コアが混在し、全コアを使うと遅いコアに引きずられるので半分までにする
 */
export function pickProcs(opts: {
  requested: number;
  via?: 'native' | 'docker';
  cpuCount?: number;
  fluidCells: number;
}): { procs: number; note?: string } {
  const via = opts.via ?? 'native';
  if (via === 'docker') {
    return opts.requested > 1 ? { procs: 1, note: 'Docker では並列実行に対応していないため、1 プロセスで計算します。' } : { procs: 1 };
  }
  if (opts.requested >= 1) return { procs: opts.requested };
  if (opts.fluidCells < PARALLEL_MIN_CELLS) return { procs: 1 };
  const cpuCount = opts.cpuCount ?? (typeof availableParallelism === 'function' ? availableParallelism() : cpus().length);
  return { procs: Math.min(4, Math.max(1, Math.floor(cpuCount / 2))) };
}

/** Re からモデルを選ぶ（自動のとき） */
export function pickModel(re: number): FlowModel {
  if (re < RE_LAMINAR_MAX) return 'laminar';
  if (re < RE_LES_MAX) return 'les';
  return 'rans';
}

/** 品質に応じて nx を増やし、全セル数が上限を超えないよう減らす */
export function scaleNx(project: Project, nx: number, quality: JobQuality): { nx: number; capped: boolean } {
  let v = Math.max(8, Math.round(nx * QUALITY_SCALE[quality]));
  const rows = (k: number): number => Math.max(1, Math.round(project.domain.height / (project.domain.width / k)));
  let capped = false;
  while (v > 8 && v * rows(v) > CELLS_MAX) {
    v--;
    capped = true;
  }
  return { nx: v, capped };
}

export function planJob(req: JobRequest): Plan {
  const notes: string[] = [];
  const options = readOptions(req.options, notes);
  const quality = req.quality ?? 'draft';
  const resolved = resolveProject(req.project, 'flow');
  const { nx, capped } = scaleNx(resolved.project, resolved.project.domain.nx, quality);
  const project: Project = { ...resolved.project, domain: { ...resolved.project.domain, nx } };
  const raster = rasterize(project);
  const domain = prepareDomain(raster);

  if (capped) notes.push(`格子が多すぎるため、全セル数の上限（${CELLS_MAX.toLocaleString('ja-JP')}）に収まるよう粗くしました。`);
  if (quality !== 'draft' || raster.nx !== resolved.grid.nx) {
    notes.push(`格子は Lite（${resolved.grid.nx} × ${resolved.grid.ny}）から変えて ${raster.nx} × ${raster.ny} にしています。結果の格子もこの大きさです。`);
  }
  if (domain.pocketCells > 0) {
    notes.push(`物体に囲まれて出入口とつながらない空洞（${domain.pocketCells} セル）は、固体として扱いました。`);
  }

  const fluid = getMaterial(project.flow.fluidId);
  const nu = fluid.viscosity ?? 1.5e-5;
  const rho = fluid.rho;
  const uInf = Math.abs(project.flow.inletVelocity);
  if (!(uInf > 1e-9)) {
    throw new Error('流入速度が 0 です。OpenFOAM では流れのない状態は解けないため、流入速度を 0 より大きくしてください。');
  }
  if (project.flow.inletVelocity < 0) notes.push('流入速度が負です。流れは常に +x 方向（左から右）として、大きさだけを使います。');

  const re = (uInf * domain.length) / nu;
  const model: FlowModel = options.model === 'auto' ? pickModel(re) : options.model;
  if (options.model === 'laminar' && re > 5000) {
    notes.push(`Re=${Math.round(re)} を層流モデルで解いています。実際の流れは乱流なので、結果は参考程度にしてください。`);
  }
  if (model === 'les' && domain.length / domain.h < 20) {
    notes.push('物体の高さが格子 20 個分に満たないため、LES の渦の解像度が足りません。品質を上げてください。');
  }

  const width = raster.nx * raster.h;
  const flowThrough = width / uInf;
  const steady = model === 'rans';
  const endTime = steady
    ? Math.min(5000, Math.max(300, Math.round(options.flowThroughs * raster.nx)))
    : options.flowThroughs * flowThrough;

  // 層流は目標クーラン数を大きくして時間刻みを広げる（LES・RANS は据え置き）。
  // 外側の反復（nOuterCorrectors）を増やすのは、クーラン数が 1 を超えると PISO の 2 回の圧力補正だけでは
  // 速度と圧力の連成が収まりきらないため
  const maxCo = options.maxCo ?? (model === 'laminar' ? MAXCO_LAMINAR_DEFAULT : MAXCO_DEFAULT);
  const nOuterCorrectors = options.nOuterCorrectors ?? (maxCo > 1 ? 3 : 1);
  if (!steady && maxCo > 1 && options.nOuterCorrectors === 1) {
    notes.push(`maxCo が 1 を超えているのに nOuterCorrectors が 1 です。発散するときは nOuterCorrectors を 3 にするか、maxCo を下げてください。`);
  }

  const spec: CaseSpec = {
    model,
    uInf,
    nu,
    rho,
    walls: project.flow.walls,
    length: domain.length,
    endTime,
    deltaT: steady ? 1 : (0.2 * raster.h) / uInf,
    // 自由流のクーラン数が maxCo を超えない刻みを上限にする。maxCo ≤ 1 なら従来どおりクーラン数 1 の刻み。
    // maxCo > 1 のときに刻みの上限が 1 のままだと、目標のクーラン数まで時間刻みを広げられないので maxCo に合わせて上げる
    maxDeltaT: (Math.max(1, maxCo) * raster.h) / uInf,
    maxCo,
    nOuterCorrectors,
    pTolerance: options.pTolerance ?? P_TOLERANCE_DEFAULT,
    // 層流・LES は既定で緩める。RANS（定常）は、反復の意味が違うので触らない
    pFinalRelTol: options.pFinalRelTol ?? (model === 'rans' ? undefined : P_FINAL_REL_TOL_DEFAULT),
    outlet: options.outlet ?? 'inletOutlet',
    domainWidth: width,
    intensity: options.turbulenceIntensity / 100,
    snapshots: snapshotCount(options.flowThroughs, domain.fluidCells),
    residualControl: true,
  };
  return { project, raster, domain, spec, options, solver: steady ? 'simpleFoam' : 'pimpleFoam', notes, rho, nu };
}
