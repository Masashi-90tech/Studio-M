// OpenFOAM アダプターの高速化（並列・圧力の条件・クーラン数）と出口の条件のテスト。
// OpenFOAM は動かさず、辞書の文字列・計画・コマンドの呼び出し順を偽の ctx で確かめる。
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { JobRequest } from '../../../src/core/engine-protocol';
import { defaultProject } from '../../../src/core/project';
import type { AdapterContext, RunResult } from '../../types';
import { type CaseSpec, decomposeParDict, fvSolution } from './dicts';
import { fieldU } from './fields';
import { mapCellsSorted } from './mesh';
import { P_TOLERANCE_DEFAULT, pickProcs, planJob, readOptions } from './plan';
import { runSolver } from './run';

const spec = (over: Partial<CaseSpec> = {}): CaseSpec => ({
  model: 'laminar',
  uInf: 0.5,
  nu: 1.5e-5,
  rho: 1.2,
  walls: 'slip',
  length: 0.1,
  endTime: 40,
  deltaT: 0.001,
  maxDeltaT: 0.01,
  maxCo: 0.7,
  intensity: 0.01,
  snapshots: 100,
  residualControl: true,
  ...over,
});

const req = (extra: Record<string, number | string | boolean> = {}, flow: Partial<ReturnType<typeof defaultProject>['flow']> = {}): JobRequest => {
  const p = defaultProject();
  p.domain = { width: 1, height: 0.5, nx: 100, autoGrid: false };
  p.flow = { fluidId: 'air', inletVelocity: 0.1, walls: 'slip', ...flow };
  p.shapes = [{ id: 'c', name: '円柱', role: 'solid', materialId: 'al6061', geom: { kind: 'circle', cx: 0.25, cy: 0.2515, r: 0.05 } }];
  return { analysis: 'flow', engine: 'openfoam', project: p, options: extra };
};

describe('辞書: 並列・圧力の条件・外側の反復・出口', () => {
  it('decomposeParDict: scotch と分割数', () => {
    const d = decomposeParDict(4);
    expect(d).toContain('numberOfSubdomains 4;');
    expect(d).toContain('method          scotch;');
    expect(d).toContain('class       dictionary;');
  });

  it('fvSolution: 既定（省略）は従来どおり 1e-7・外側 1 回。指定すると変わる', () => {
    const old = fvSolution(spec());
    expect(old).toContain('tolerance       1e-7;');
    expect(old).toContain('nOuterCorrectors 1;');
    const fast = fvSolution(spec({ pTolerance: 1e-6, nOuterCorrectors: 3 }));
    expect(fast).toContain('tolerance       0.000001;'); // num() は 1e-6 を小数で書く
    expect(fast).toContain('nOuterCorrectors 3;');
    // 速度・k・ω の許容誤差は変えない
    expect(fast).toContain('tolerance       1e-9;');
    // RANS は対象外
    expect(fvSolution(spec({ model: 'rans', pTolerance: 1e-6 }))).toContain('tolerance       1e-8;');
  });

  it('fieldU: 出口は既定が inletOutlet、advective を選ぶと文字列が変わる', () => {
    expect(fieldU(spec(), 'uniform (0.5 0 0)')).toMatch(/outlet\s*\{[^}]*inletOutlet/);
    expect(fieldU(spec({ outlet: 'inletOutlet' }), 'uniform (0.5 0 0)')).toMatch(/outlet\s*\{[^}]*inletOutlet/);
    const adv = fieldU(spec({ outlet: 'advective', domainWidth: 2 }), 'uniform (0.5 0 0)');
    expect(adv).toMatch(/outlet\s*\{[^}]*type\s+advective;[^}]*phi\s+phi;[^}]*fieldInf\s+\(0\.5 0 0\);[^}]*lInf\s+1;[^}]*value\s+uniform \(0\.5 0 0\)/);
    expect(adv).not.toMatch(/outlet\s*\{[^}]*inletOutlet/);
    expect(adv).toMatch(/inlet\s*\{[^}]*fixedValue/); // 入口は変えない
  });
});

describe('readOptions: 新しいオプション', () => {
  it('省略時は何も足さない（従来の形のまま）', () => {
    expect(readOptions(undefined)).toEqual({ model: 'auto', flowThroughs: 2, turbulenceIntensity: 1 });
    expect(readOptions({ procs: 0, maxCo: 0, nOuterCorrectors: 0 })).toEqual({ model: 'auto', flowThroughs: 2, turbulenceIntensity: 1 });
  });

  it('明示指定はそのまま使う', () => {
    const o = readOptions({ procs: 3, pTolerance: 1e-7, maxCo: 0.7, nOuterCorrectors: 1, outlet: 'advective' });
    expect(o).toMatchObject({ procs: 3, pTolerance: 1e-7, maxCo: 0.7, nOuterCorrectors: 1, outlet: 'advective' });
    expect(readOptions({ outlet: 'bogus' }).outlet).toBeUndefined();
  });

  it('不正値は丸めて notes に理由を書く', () => {
    const notes: string[] = [];
    const o = readOptions({ procs: 99, pTolerance: -1, maxCo: 100, nOuterCorrectors: 50 }, notes);
    expect(o.procs).toBe(16);
    expect(o.pTolerance).toBeUndefined();
    expect(o.maxCo).toBe(10);
    expect(o.nOuterCorrectors).toBe(10);
    expect(notes).toHaveLength(4);
    const n2: string[] = [];
    expect(readOptions({ maxCo: -1, pTolerance: 1 }, n2)).toMatchObject({ pTolerance: 1e-3 });
    expect(readOptions({ maxCo: -1 }).maxCo).toBeUndefined();
    expect(n2.join()).toContain('pTolerance');
  });
});

describe('planJob: 既定の maxCo・外側の反復・圧力の条件', () => {
  it('層流の既定: maxCo 1、外側 1 回（PISO）、1e-6、刻みの上限は maxCo に合わせる', () => {
    const plan = planJob(req());
    expect(plan.spec.model).toBe('laminar');
    expect(plan.spec.maxCo).toBe(1);
    expect(plan.spec.nOuterCorrectors).toBe(1);
    expect(plan.spec.pTolerance).toBe(P_TOLERANCE_DEFAULT);
    expect(plan.spec.outlet).toBe('inletOutlet');
    expect(plan.spec.maxDeltaT).toBeCloseTo(plan.raster.h / plan.spec.uInf, 9);
    // maxCo を 1 より大きくしたときだけ、刻みの上限も広がる
    expect(planJob(req({ maxCo: 2 })).spec.maxDeltaT).toBeCloseTo((2 * plan.raster.h) / plan.spec.uInf, 9);
    expect(plan.spec.domainWidth).toBeCloseTo(1, 9);
  });

  it('LES は据え置き（0.7・外側 1 回）、maxCo の明示が優先される', () => {
    const les = planJob(req({ model: 'les' }));
    expect(les.spec.maxCo).toBe(0.7);
    expect(les.spec.nOuterCorrectors).toBe(1);
    expect(les.spec.maxDeltaT).toBeCloseTo(les.raster.h / les.spec.uInf, 9);
    const les2 = planJob(req({ model: 'les', maxCo: 1.5 }));
    expect(les2.spec.maxCo).toBe(1.5);
    expect(les2.spec.nOuterCorrectors).toBe(3);
  });

  it('旧設定へ戻せる（maxCo 0.7・外側 1・1e-7）', () => {
    const plan = planJob(req({ maxCo: 0.7, nOuterCorrectors: 1, pTolerance: 1e-7, procs: 1 }));
    expect(plan.spec).toMatchObject({ maxCo: 0.7, nOuterCorrectors: 1, pTolerance: 1e-7 });
    expect(plan.spec.maxDeltaT).toBeCloseTo(plan.raster.h / plan.spec.uInf, 9);
    expect(plan.notes.join()).not.toContain('nOuterCorrectors');
  });

  it('RANS は maxCo の既定を変えない', () => {
    expect(planJob(req({}, { inletVelocity: 5 })).spec.maxCo).toBe(0.7);
  });

  it('不正値は丸めて notes に出る', () => {
    const plan = planJob(req({ maxCo: 99, pTolerance: 0 }));
    expect(plan.spec.maxCo).toBe(10);
    expect(plan.spec.pTolerance).toBe(P_TOLERANCE_DEFAULT);
    expect(plan.notes.join('\n')).toContain('maxCo');
    expect(plan.notes.join('\n')).toContain('pTolerance');
  });

  it('maxCo > 1 で外側の反復を 1 にしたときは、不安定なら直すよう案内する', () => {
    expect(planJob(req({ maxCo: 2, nOuterCorrectors: 1 })).notes.join()).toContain('nOuterCorrectors を 3');
  });
});

describe('pFinalRelTol: 最後の圧力の補正の相対許容', () => {
  it('dicts: 省略は 0（今までと同じ）、指定すると pFinal の relTol に入る。planJob: 層流・LES の既定は 0.01', () => {
    const pFinal = (text: string): string => /pFinal\s*\{[^}]*\}/.exec(text)?.[0] ?? '';
    expect(pFinal(fvSolution(spec()))).toMatch(/relTol\s+0;/);
    expect(pFinal(fvSolution(spec({ pFinalRelTol: 0.01 })))).toMatch(/relTol\s+0\.01;/);
    // 層流・LES の既定は 0.01。0 の明示は従来の厳しい収束。RANS は触らない
    expect(planJob(req({})).spec.pFinalRelTol).toBe(0.01);
    expect(planJob(req({ pFinalRelTol: 0 })).spec.pFinalRelTol).toBe(0);
    expect(planJob(req({ model: 'les' })).spec.pFinalRelTol).toBe(0.01);
    expect(planJob(req({}, { inletVelocity: 5 })).spec.pFinalRelTol).toBeUndefined();
    expect(planJob(req({ pFinalRelTol: 0.05 })).spec.pFinalRelTol).toBe(0.05);
  });
  it('負の値は 0 に、大きすぎる値は 0.5 に丸めて notes に出る', () => {
    const neg = planJob(req({ pFinalRelTol: -1 }));
    expect(neg.spec.pFinalRelTol).toBe(0);
    expect(neg.notes.join()).toContain('pFinalRelTol');
    const big = planJob(req({ pFinalRelTol: 9 }));
    expect(big.spec.pFinalRelTol).toBe(0.5);
  });
});

describe('pickProcs: 並列プロセス数', () => {
  it('自動: native は min(4, floor(コア数 / 2))、最低 1', () => {
    expect(pickProcs({ requested: 0, cpuCount: 8, fluidCells: 50_000 }).procs).toBe(4);
    expect(pickProcs({ requested: 0, cpuCount: 16, fluidCells: 50_000 }).procs).toBe(4);
    expect(pickProcs({ requested: 0, cpuCount: 4, fluidCells: 50_000 }).procs).toBe(2);
    expect(pickProcs({ requested: 0, cpuCount: 2, fluidCells: 50_000, via: 'native' }).procs).toBe(1);
    expect(pickProcs({ requested: 0, cpuCount: 1, fluidCells: 50_000 }).procs).toBe(1);
  });
  it('小さい格子は 1', () => {
    expect(pickProcs({ requested: 0, cpuCount: 8, fluidCells: 4_999 }).procs).toBe(1);
    expect(pickProcs({ requested: 0, cpuCount: 8, fluidCells: 5_000 }).procs).toBe(4);
  });
  it('Docker は 1（明示しても 1 で、理由を返す）', () => {
    expect(pickProcs({ requested: 0, via: 'docker', cpuCount: 8, fluidCells: 50_000 })).toEqual({ procs: 1 });
    const r = pickProcs({ requested: 4, via: 'docker', cpuCount: 8, fluidCells: 50_000 });
    expect(r.procs).toBe(1);
    expect(r.note).toContain('Docker');
  });
  it('明示指定が優先される（1 は並列なし、2 以上はそのまま）', () => {
    expect(pickProcs({ requested: 1, cpuCount: 8, fluidCells: 50_000 }).procs).toBe(1);
    expect(pickProcs({ requested: 6, cpuCount: 2, fluidCells: 100 }).procs).toBe(6);
  });
});

describe('runSolver: コマンドの順序とやり直し', () => {
  /** 偽の ctx。fail に当てはまるコマンドは終了コード 1 にする（text はその出力） */
  async function fakeCtx(opts: { via?: 'native' | 'docker'; fail?: (cmd: string, args: string[]) => string | undefined; throwFor?: string }): Promise<{
    ctx: AdapterContext;
    calls: string[];
    logs: string[];
    dir: string;
  }> {
    const dir = await mkdtemp(join(tmpdir(), 'studio-m-fast-'));
    await mkdir(join(dir, '0'), { recursive: true });
    const calls: string[] = [];
    const logs: string[] = [];
    const ctx: AdapterContext = {
      workDir: dir,
      via: opts.via,
      signal: new AbortController().signal,
      log: (l) => logs.push(l),
      progress: () => undefined,
      run: async (cmd, args): Promise<RunResult> => {
        calls.push([cmd, ...args].join(' '));
        if (opts.throwFor === cmd) throw Object.assign(new Error(`spawn ${cmd} ENOENT`), { code: 'ENOENT' });
        if (cmd === 'decomposePar') await mkdir(join(dir, 'processor0'), { recursive: true });
        const bad = opts.fail?.(cmd, args);
        if (bad !== undefined) return { code: 1, stdout: bad, stderr: '' };
        return { code: 0, stdout: 'Time = 1\n', stderr: '' };
      },
    };
    return { ctx, calls, logs, dir };
  }

  const plan = (options: JobRequest['options']) => {
    // 流体セルを多くして自動でも並列になるようにする
    const r = req(options);
    r.project.domain = { width: 1, height: 0.5, nx: 200, autoGrid: false };
    return planJob(r);
  };
  const mapOf = (p: ReturnType<typeof planJob>): Int32Array => mapCellsSorted(p.domain);

  it('並列: decomposePar → mpirun -np 4 pimpleFoam -parallel → reconstructPar', async () => {
    const p = plan({ procs: 4 });
    const { ctx, calls, dir } = await fakeCtx({});
    const out = await runSolver({ plan: p, ctx, cellToRaster: mapOf(p), onLine: () => undefined });
    expect(calls).toEqual(['decomposePar', 'mpirun -np 4 pimpleFoam -parallel', 'reconstructPar']);
    expect(out.procs).toBe(4);
    expect(out.warnings.join()).toContain('4 プロセスの並列');
    expect(await readFile(join(dir, 'system/decomposeParDict'), 'utf8')).toContain('numberOfSubdomains 4;');
    expect(await readFile(join(dir, 'log.pimpleFoam'), 'utf8')).toContain('Time = 1');
    expect((await readdir(dir)).some((n) => n.startsWith('processor'))).toBe(false); // 後片づけ
    await rm(dir, { recursive: true, force: true });
  });

  it('並列なし（procs: 1）と Docker は、そのままソルバーを 1 回', async () => {
    const p = plan({ procs: 1 });
    const a = await fakeCtx({});
    await runSolver({ plan: p, ctx: a.ctx, cellToRaster: mapOf(p), onLine: () => undefined });
    expect(a.calls).toEqual(['pimpleFoam']);
    const p2 = plan({ procs: 4 });
    const b = await fakeCtx({ via: 'docker' });
    const out = await runSolver({ plan: p2, ctx: b.ctx, cellToRaster: mapOf(p2), onLine: () => undefined });
    expect(b.calls).toEqual(['pimpleFoam']);
    expect(out.warnings.join()).toContain('Docker');
    await rm(a.dir, { recursive: true, force: true });
    await rm(b.dir, { recursive: true, force: true });
  });

  it('mpirun が失敗（起動できない）したら 1 プロセスでやり直し、warnings に書く', async () => {
    const p = plan({ procs: 4 });
    const { ctx, calls, logs, dir } = await fakeCtx({ fail: (cmd) => (cmd === 'mpirun' ? 'mpirun: command not allowed' : undefined) });
    const out = await runSolver({ plan: p, ctx, cellToRaster: mapOf(p), onLine: () => undefined });
    expect(calls).toEqual(['decomposePar', 'mpirun -np 4 pimpleFoam -parallel', 'pimpleFoam']);
    expect(out.procs).toBe(1);
    expect(out.warnings.join()).toContain('並列にできなかった');
    expect(logs.join('\n')).toContain('並列実行を始められなかったので、1 プロセスで計算します（理由:');
    expect((await readdir(dir)).some((n) => n.startsWith('processor'))).toBe(false);
    await rm(dir, { recursive: true, force: true });
  });

  it('mpirun のコマンドが見つからない（ENOENT）ときも 1 プロセスでやり直す', async () => {
    const p = plan({ procs: 2 });
    const { ctx, calls, dir } = await fakeCtx({ throwFor: 'mpirun' });
    const out = await runSolver({ plan: p, ctx, cellToRaster: mapOf(p), onLine: () => undefined });
    expect(calls.at(-1)).toBe('pimpleFoam');
    expect(out.procs).toBe(1);
    await rm(dir, { recursive: true, force: true });
  });

  it('発散は並列なしにやり直さず、そのまま日本語の例外にする', async () => {
    const p = plan({ procs: 4 });
    const { ctx, calls, dir } = await fakeCtx({ fail: (cmd) => (cmd === 'mpirun' ? 'Floating point exception\nTime = 3\n' : undefined) });
    await expect(runSolver({ plan: p, ctx, cellToRaster: mapOf(p), onLine: () => undefined })).rejects.toThrow(/発散|失敗/);
    // 発散と判定されたときは再実行しない（判定されなくても、並列なしでやり直した後に失敗する）
    expect(calls.filter((c) => c === 'pimpleFoam').length).toBeLessThanOrEqual(1);
    await rm(dir, { recursive: true, force: true });
  });

  it('advective で起動に失敗したら、inletOutlet に書き直してやり直す', async () => {
    const p = plan({ procs: 1, outlet: 'advective' });
    let n = 0;
    const { ctx, calls, logs, dir } = await fakeCtx({
      fail: (cmd) => (cmd === 'pimpleFoam' && n++ === 0 ? '--> FOAM FATAL IO ERROR: Unknown patchField type advective for patch outlet' : undefined),
    });
    const { mkdir: mk } = await import('node:fs/promises');
    await mk(join(dir, 'constant/polyMesh'), { recursive: true });
    const out = await runSolver({ plan: p, ctx, cellToRaster: mapOf(p), onLine: () => undefined });
    expect(calls).toEqual(['pimpleFoam', 'pimpleFoam']);
    expect(out.outlet).toBe('inletOutlet');
    expect(out.warnings.join()).toContain('advective が使えなかった');
    expect(logs.join('\n')).toContain('inletOutlet に戻してやり直します');
    expect(await readFile(join(dir, '0/U'), 'utf8')).toMatch(/outlet\s*\{[^}]*inletOutlet/);
    await rm(dir, { recursive: true, force: true });
  });

  it('advective でない失敗で並列なしのときは、そのまま例外', async () => {
    const p = plan({ procs: 1 });
    const { ctx, dir } = await fakeCtx({ fail: (cmd) => (cmd === 'pimpleFoam' ? 'FOAM FATAL ERROR: something else' : undefined) });
    await expect(runSolver({ plan: p, ctx, cellToRaster: mapOf(p), onLine: () => undefined })).rejects.toThrow('失敗');
    await rm(dir, { recursive: true, force: true });
  });
});

describe('ラッパー経由で通る引数', () => {
  it('並列のコマンドは安全な文字だけ', async () => {
    const { joinShellCommand } = await import('../../server/launcher');
    const { OPENFOAM_APP_COMMANDS } = await import('../../server/openfoam-app');
    expect(() => joinShellCommand('mpirun', ['-np', '4', 'pimpleFoam', '-parallel'])).not.toThrow();
    expect(() => joinShellCommand('decomposePar', [])).not.toThrow();
    for (const c of ['decomposePar', 'reconstructPar', 'mpirun']) expect(OPENFOAM_APP_COMMANDS).toContain(c);
  });
});
