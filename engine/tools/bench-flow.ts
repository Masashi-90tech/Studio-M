// OpenFOAM（流れ解析）の設定を A/B で比べる道具。本物の Studio M Engine を立て、HTTP でジョブを投げ、
// 「翼型（NACA 0012, 迎角 8°）」プリセットと同じプロジェクトを設定ごとに順に解いて、表で出す。
//   npx vite-node engine/tools/bench-flow.ts（スリープすると途中で止まるので、`caffeinate -i npx vite-node engine/tools/bench-flow.ts` で動かす）
// 環境変数:
//   STUDIO_M_BENCH_FLOWTHROUGHS  流れが領域を通り抜ける回数（既定 2）
//   STUDIO_M_BENCH_ONLY          カンマ区切りで設定を絞る（例: baseline,fast）。名前は baseline / fast / fast+advective / parallel only
//   STUDIO_M_OPENFOAM_APP        OpenFOAM.app のパス（省略すると /Applications から自動で探す）
//
// 合格の目安（docs/ENGINE.md にも書いてある）:
//   - fast の抗力の後半平均が baseline と 2% 以内
//   - 揚力は揺れる量なので、後半平均で 5% 以内
//   - 時間は baseline の 1/5 以下（目標）
// 翼型の形は src/ui/airfoil.ts の nacaAirfoil と同じ（engine から src/ui は import できないので、ここに写している）。
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { arch, cpus, homedir, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JobRequest } from '../../src/core/engine-protocol';
import { decodeJobState } from '../../src/core/engine-wire';
import { defaultProject } from '../../src/core/project';
import type { Project, ResultSet } from '../../src/core/types';
import { loadAdapters } from '../server/adapters';
import { findOpenFoamLauncher } from '../server/openfoam-app';
import { createEngineService } from '../server/service';

/** 通信の一時的な失敗（スリープ復帰後の接続切れなど）で道具が落ちないよう、数回やり直す */
async function fetchRetry(url: string, init?: RequestInit): Promise<Response> {
  let last: unknown;
  for (let i = 0; i < 6; i++) {
    try {
      return await fetch(url, { ...init, keepalive: false });
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  throw last;
}

/** NACA 4 桁翼型の多角形（src/ui/airfoil.ts の nacaAirfoil と同じ式）。迎角は前縁まわりに時計回り */
function nacaAirfoil(code: string, chord: number, aoaDeg: number, x: number, y: number, n = 40): [number, number][] {
  const m = Number(code[0]) / 100;
  const p = Number(code[1]) / 10;
  const t = Number(code.slice(2)) / 100;
  const thickness = (xc: number): number => 5 * t * (0.2969 * Math.sqrt(xc) - 0.126 * xc - 0.3516 * xc * xc + 0.2843 * xc ** 3 - 0.1036 * xc ** 4);
  const camber = (xc: number): { yc: number; dyc: number } => {
    if (m === 0 || p === 0) return { yc: 0, dyc: 0 };
    return xc < p
      ? { yc: (m / (p * p)) * (2 * p * xc - xc * xc), dyc: ((2 * m) / (p * p)) * (p - xc) }
      : { yc: (m / (1 - p) ** 2) * (1 - 2 * p + 2 * p * xc - xc * xc), dyc: ((2 * m) / (1 - p) ** 2) * (p - xc) };
  };
  const upper: [number, number][] = [];
  const lower: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    const xc = (1 - Math.cos((Math.PI * i) / (n - 1))) / 2;
    const yt = thickness(xc);
    const { yc, dyc } = camber(xc);
    const th = Math.atan(dyc);
    upper.push([xc - yt * Math.sin(th), yc + yt * Math.cos(th)]);
    lower.push([xc + yt * Math.sin(th), yc - yt * Math.cos(th)]);
  }
  const loop = [...upper.slice().reverse(), ...lower.slice(1, n - 1)];
  const a = (aoaDeg * Math.PI) / 180;
  const ca = Math.cos(a);
  const sa = Math.sin(a);
  return loop.map(([xc, yc]): [number, number] => {
    const px = xc * chord;
    const py = yc * chord;
    return [x + px * ca + py * sa, y - px * sa + py * ca];
  });
}

/** presets.ts の airfoil() と同じプロジェクト（領域 800 × 400 mm、厚さ 10 mm、空気 0.2 m/s、上下は slip） */
function airfoilProject(): Project {
  const p = defaultProject();
  p.name = '翼型（NACA 0012, 迎角 8°）';
  p.domain = { width: 0.8, height: 0.4, nx: 320, autoGrid: true };
  p.thickness = 0.01;
  p.shapes = [{ id: 'airfoil', name: 'NACA 0012', role: 'solid', materialId: 'abs', geom: { kind: 'polygon', points: nacaAirfoil('0012', 0.2, 8, 0.2, 0.215, 40) } }];
  p.flow = { fluidId: 'air', inletVelocity: 0.2, walls: 'slip' };
  return p;
}

interface Config {
  name: string;
  options: Record<string, number | string>;
}
const flowThroughs = Number(process.env.STUDIO_M_BENCH_FLOWTHROUGHS ?? 2);
// 旧設定（精度を優先する設定）
const LEGACY = { pTolerance: 1e-7, pFinalRelTol: 0, maxCo: 0.7, nOuterCorrectors: 1, outlet: 'inletOutlet' } as const;
const CONFIGS: Config[] = [
  { name: 'baseline', options: { ...LEGACY, procs: 1 } },
  { name: 'fast', options: {} },
  { name: 'fast+advective', options: { outlet: 'advective' } },
  { name: 'parallel only', options: { ...LEGACY } },
  // もっと速くする候補（精度は baseline との差で見る）
  // fast は pFinalRelTol 0.01 を含む。fast+strict はそれを 0（従来）に戻したもの（効果の確認用）
  { name: 'fast+strict', options: { pFinalRelTol: 0 } },
  // クーラン数を上げるときは、外側の反復も 1 のままにして（既定は maxCo > 1 で 3 回になる）、PISO のまま試す
  { name: 'fast+co1.5piso', options: { maxCo: 1.5, nOuterCorrectors: 1 } },
  { name: 'fast+p0.05', options: { pFinalRelTol: 0.05 } },
];
const only = process.env.STUDIO_M_BENCH_ONLY?.split(',').map((s) => s.trim()).filter(Boolean);
// 既定は元の 4 設定。候補（fast+pfinal など）は STUDIO_M_BENCH_ONLY で名前を指定したときだけ動かす
const DEFAULT_NAMES = ['baseline', 'fast', 'fast+advective', 'parallel only'];
const configs = CONFIGS.filter((c) => (only ? only.includes(c.name) : DEFAULT_NAMES.includes(c.name)));

/** 時間の後ろ半分の平均と振幅（最大と最小の差の半分）。履歴がなければ最後の値 */
function tailStats(r: ResultSet, key: string): { mean: number; amp: number } {
  const h = r.history.find((x) => x.key === key);
  if (h && h.t.length > 1) {
    const t0 = h.t[h.t.length - 1] / 2;
    const v = h.values.filter((_, i) => h.t[i] >= t0);
    if (v.length > 0) return { mean: v.reduce((a, b) => a + b, 0) / v.length, amp: (Math.max(...v) - Math.min(...v)) / 2 };
  }
  const last = r.scalars.find((s) => s.key === key)?.value ?? NaN;
  return { mean: last, amp: 0 };
}

const TOKEN = 'bench-token-0123456789abcdef';
const workRoot = await mkdtemp(join(tmpdir(), 'studio-m-bench-flow-'));
const service = createEngineService({ adapters: loadAdapters(), token: TOKEN, port: 0, workRoot, commandLaunchers: findOpenFoamLauncher() });
const base = `http://127.0.0.1:${await service.listen()}`;
const headers = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
console.log(`環境: ${platform()} ${arch()}、CPU ${cpus().length} 個、通り抜け ${flowThroughs} 回、設定 ${configs.map((c) => c.name).join(' / ')}`);

interface Row {
  name: string;
  seconds: number;
  steps: number | undefined;
  drag: { mean: number; amp: number };
  lift: { mean: number; amp: number };
  procs: number;
  warnings: string[];
  status: string;
  error?: string;
}
const rows: Row[] = [];

try {
  for (const cfg of configs) {
    const body: JobRequest = {
      analysis: 'flow',
      engine: 'openfoam',
      project: airfoilProject(),
      quality: 'draft',
      // 自動選択（Re で決まる）に任せると設定間で変わりうるので、層流に固定して比べる
      options: { model: 'laminar', flowThroughs, ...cfg.options },
    };
    console.log(`\n--- ${cfg.name}: ${JSON.stringify(cfg.options)}`);
    const t0 = performance.now();
    const posted = (await (await fetchRetry(`${base}/jobs`, { method: 'POST', headers, body: JSON.stringify(body) })).json()) as { id: string };
    let job;
    let lastPrint = t0;
    for (;;) {
      job = decodeJobState(JSON.parse(await (await fetchRetry(`${base}/jobs/${posted.id}`, { headers })).text()));
      if (performance.now() - lastPrint >= 30_000) {
        lastPrint = performance.now();
        console.log(`  ${((performance.now() - t0) / 1000).toFixed(0)} 秒: ${job.message}`);
      }
      if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    const seconds = (performance.now() - t0) / 1000;
    let steps: number | undefined;
    if (job.files?.some((f) => f.name === 'log.pimpleFoam')) {
      const log = await (await fetchRetry(`${base}/jobs/${posted.id}/files/${encodeURIComponent('log.pimpleFoam')}`, { headers })).text();
      steps = (log.match(/^Time = /gm) ?? []).length;
    }
    const r = job.result;
    const warnings = r?.warnings ?? [];
    const par = warnings.map((w) => /(\d+) プロセスの並列/.exec(w)?.[1]).find(Boolean);
    rows.push({
      name: cfg.name,
      seconds,
      steps,
      drag: r ? tailStats(r, 'drag') : { mean: NaN, amp: NaN },
      lift: r ? tailStats(r, 'lift') : { mean: NaN, amp: NaN },
      procs: par ? Number(par) : 1,
      warnings: warnings.filter((w) => /並列|advective|maxCo|pTolerance|nOuter/.test(w)),
      status: job.status,
      error: job.error,
    });
  }
} finally {
  await service.close();
  await rm(workRoot, { recursive: true, force: true });
}

// ---- 表 ----
// baseline（約 15 分）は、一度測ったら保存して、次回から使い回す（通り抜けの回数ごと）
const cacheFile = join(homedir(), '.studio-m', `bench-flow-baseline-${flowThroughs}.json`);
const measured = rows.find((r) => r.name === 'baseline' && r.status === 'done');
if (measured) {
  try {
    await mkdir(join(homedir(), '.studio-m'), { recursive: true });
    await writeFile(cacheFile, JSON.stringify(measured));
  } catch {
    // 保存できなくても表は出す
  }
} else if (rows.length > 0) {
  try {
    const cached = JSON.parse(await readFile(cacheFile, 'utf8')) as (typeof rows)[number];
    rows.unshift({ ...cached, name: 'baseline', warnings: ['前回の測定を使っています（再測定するには STUDIO_M_BENCH_ONLY=baseline,...）'] });
  } catch {
    // 保存がなければ、差は出さない
  }
}
const ref = rows.find((r) => r.name === 'baseline');
const pct = (v: number, r: number | undefined): string => (r === undefined || !Number.isFinite(r) || r === 0 ? '-' : `${(((v - r) / Math.abs(r)) * 100).toFixed(1)}%`);
const f = (v: number): string => (Number.isFinite(v) ? v.toPrecision(4) : '-');
console.log('\n設定             状態   秒     倍速   ステップ  procs  抗力平均 (±振幅)        差     揚力平均 (±振幅)        差');
for (const r of rows) {
  console.log(
    [
      r.name.padEnd(16),
      r.status.padEnd(6),
      r.seconds.toFixed(0).padStart(5),
      (ref ? `${(ref.seconds / r.seconds).toFixed(1)}x` : '-').padStart(6),
      String(r.steps ?? '-').padStart(8),
      String(r.procs).padStart(6),
      `${f(r.drag.mean)} (±${f(r.drag.amp)})`.padEnd(22),
      pct(r.drag.mean, ref?.drag.mean).padStart(6),
      `${f(r.lift.mean)} (±${f(r.lift.amp)})`.padEnd(22),
      pct(r.lift.mean, ref?.lift.mean).padStart(6),
    ].join(' '),
  );
  for (const w of r.warnings) console.log(`    注意: ${w}`);
  if (r.error) console.log(`    エラー: ${r.error}`);
}
const fast = rows.find((r) => r.name === 'fast');
if (ref && fast) {
  const d = Math.abs((fast.drag.mean - ref.drag.mean) / ref.drag.mean) * 100;
  const l = Math.abs((fast.lift.mean - ref.lift.mean) / ref.lift.mean) * 100;
  const ok = (b: boolean): string => (b ? '合格' : '不合格');
  console.log(`\n合格の目安: 抗力 2% 以内 ${ok(d <= 2)}（${d.toFixed(1)}%）、揚力 5% 以内 ${ok(l <= 5)}（${l.toFixed(1)}%）、時間 1/5 以下 ${ok(fast.seconds <= ref.seconds / 5)}（${(fast.seconds / ref.seconds).toFixed(2)} 倍）`);
}
