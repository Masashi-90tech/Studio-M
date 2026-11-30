// Studio M Engine の OpenFOAM アダプター（流れ解析 'flow' の本計算）。
//
// Studio M の格子（ラスター）から 1 セル厚の擬似 2D メッシュを blockMesh で作り、物体のセルを
// subsetMesh で抜いて階段状の障害物にする。非圧縮流れを pimpleFoam（層流・LES）または
// simpleFoam（RANS）で解き、速度・圧力・力を Lite と同じ ResultSet に戻す。
//
// 辞書の書き方は Debian/Ubuntu の openfoam（v1912）と Docker の opencfd/openfoam-default:2406 の
// 両方で読める範囲に限る（dicts.ts の冒頭を参照）。

import type { EngineCapability, EngineInfo, JobRequest } from '../../../src/core/engine-protocol';
import type { AdapterContext, DetectContext, EngineAdapter, SolveOutput } from '../../types';
import { openfoamInstallGuide } from './guide';
import { solveFlow } from './run';

const CAPABILITIES: EngineCapability[] = [
  {
    analysis: 'flow',
    engine: 'openfoam',
    label: 'OpenFOAM で本計算',
    options: [
      {
        key: 'model',
        label: '流れのモデル',
        kind: 'select',
        default: 'auto',
        choices: [
          { value: 'auto', label: '自動（Re で選ぶ）' },
          { value: 'laminar', label: '層流（Re 1000 未満向け）' },
          { value: 'les', label: 'LES（Smagorinsky。2D では定性的）' },
          { value: 'rans', label: 'RANS（定常・k-ω SST。高 Re 向け）' },
        ],
        hint: '自動のときは Re < 1000 で層流、2 万未満で LES、それ以上で RANS',
      },
      {
        key: 'flowThroughs',
        label: '流れが領域を通り抜ける回数',
        kind: 'number',
        default: 2,
        hint: '層流・LES の計算時間 = 回数 × 領域の幅 / 流入速度。既定の 2 回は様子見（数分程度）。渦放出をきちんと見るなら 6 以上（時間も比例して延びる）。RANS では反復回数の目安（回数 × nx）',
      },
      {
        key: 'turbulenceIntensity',
        label: '流入の乱流強度',
        kind: 'number',
        default: 1,
        unit: '%',
        hint: 'RANS の流入の乱れ（1〜5% が目安）。層流・LES では使いません',
      },
      {
        key: 'procs',
        label: '並列プロセス数（0 = 自動、1 = 並列なし）',
        kind: 'number',
        default: 0,
        hint: '自動は、PC のコア数の半分（最大 4）。小さい格子と Docker では 1 です。mpirun が使えないときは自動で 1 プロセスに戻して計算します（時間がかかります）',
      },
      {
        key: 'pTolerance',
        label: '圧力の収束条件（絶対誤差）',
        kind: 'number',
        default: 1e-6,
        hint: '速さを優先して圧力の条件とクーラン数を緩めています。精度を優先するときは、pTolerance を 1e-7、maxCo を 0.7、pFinalRelTol を 0 にしてください（層流・LES のみ）',
      },
      {
        key: 'pFinalRelTol',
        label: '最後の圧力の補正の相対許容（0 = 絶対誤差まで下げる）',
        kind: 'number',
        default: 0.01,
        hint: '速さを優先して、圧力の最後の反復を早めに打ち切ります（層流・LES のみ。Mac の実測で約 1.3 倍速く、抗力・揚力は変わりませんでした）。精度を最優先するときは 0 にしてください',
      },
      {
        key: 'maxCo',
        label: '目標クーラン数（0 = モデルごとの既定）',
        kind: 'number',
        default: 0,
        hint: '既定は層流 2、LES 0.7。大きいほど速く、小さいほど精度が高く安定です。発散するときは下げてください。精度を優先するなら 0.7（RANS では使いません）',
      },
      {
        key: 'nOuterCorrectors',
        label: '外側の反復回数（0 = 自動）',
        kind: 'number',
        default: 0,
        hint: '自動は maxCo が 1 を超えるとき 3、そうでなければ 1。クーラン数を上げて不安定なときに増やします（層流・LES のみ）',
      },
      {
        key: 'outlet',
        label: '出口の条件（速度）',
        kind: 'select',
        default: 'inletOutlet',
        choices: [
          { value: 'inletOutlet', label: 'inletOutlet（逆流を止める。従来どおり）' },
          { value: 'advective', label: 'advective（渦を流し出す。実験的）' },
        ],
        hint: '渦が出口で不自然に曲がるときに advective を試してください。使えない版では自動で inletOutlet に戻します',
      },
    ],
  },
];

/** `blockMesh -help` などの出力から版を取り出す（例: "Using: OpenFOAM- (1912) …" → "v1912"、"OpenFOAM-v2406" → "v2406"） */
export function parseOpenFoamVersion(output: string): string | undefined {
  const m = /OpenFOAM-?\s*\(?(v?\d{4})\)?/.exec(output) ?? /OPENFOAM=(\d{4})/.exec(output);
  if (!m) return undefined;
  return m[1].startsWith('v') ? m[1] : `v${m[1]}`;
}

export const openfoamAdapter: EngineAdapter = {
  id: 'openfoam',
  // 辞書の書き方は v1912（Debian/Ubuntu の apt）と v2406（このイメージ）の両方で読めるものに保つこと
  dockerImage: 'opencfd/openfoam-default:2406',
  capabilities: CAPABILITIES,

  async detect(ctx: DetectContext): Promise<EngineInfo> {
    const base = { id: 'openfoam' as const, name: 'OpenFOAM', license: 'GPL-3.0' };
    const probe = await ctx.probe('blockMesh', ['-help']).catch(() => ({ ok: false, output: '' }));
    const version = parseOpenFoamVersion(probe.output);
    if (probe.ok && version) {
      // Mac の OpenFOAM.app 経由（ラッパーが環境を読み込む）のときは、その旨を知らせる
      const label = ctx.launcherLabel?.('blockMesh');
      const viaApp = label ? { note: `${label}を使います` } : {};
      return { ...base, available: true, version, via: 'native', ...viaApp };
    }
    if (!probe.ok && /Could not find mandatory etc entry|did not locate installation path/.test(probe.output)) {
      // コマンドはあるが環境が読み込まれていない
      return {
        ...base,
        available: false,
        via: ctx.dockerAvailable ? 'docker' : 'none',
        note: 'OpenFOAM は入っていますが環境が読み込まれていません。OpenFOAM の bashrc を読み込んだ状態でエンジンを起動するか、WM_PROJECT_DIR=/usr/share/openfoam を設定してください。',
      };
    }
    if (ctx.dockerAvailable) {
      return {
        ...base,
        available: true,
        via: 'docker',
        note: 'Docker のイメージ opencfd/openfoam-default:2406 で動かします（初回はイメージの取得に時間がかかります）。',
      };
    }
    return { ...base, available: false, via: 'none', note: openfoamInstallGuide({ platform: process.platform, arch: process.arch }) };
  },

  async solve(req: JobRequest, ctx: AdapterContext): Promise<SolveOutput> {
    if (req.analysis !== 'flow') throw new Error(`OpenFOAM アダプターは流れ解析（flow）だけに対応しています（${req.analysis}）。`);
    return solveFlow(req, ctx);
  },
};
