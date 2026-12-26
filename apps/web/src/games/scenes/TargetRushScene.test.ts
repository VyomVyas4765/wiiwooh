import { beforeEach, describe, expect, it, vi } from "vitest";
import { inputAdapter } from "../systems/InputAdapter";
import type { SceneScore } from "../types";

// Phaser needs a canvas. This stand-in accepts any drawing call, so the real scene code still runs.
vi.mock("phaser", () => {
  const anything: unknown = new Proxy(function () {}, {
    get: (_, key) => (key === Symbol.toPrimitive ? () => "" : anything),
    apply: () => anything,
    construct: () => anything as object,
  });
  class Scene {
    now = 0;
    timers: { at: number; run: () => void }[] = [];
    registry = new Map();
    scale = { width: 1280, height: 720, on: vi.fn(), off: vi.fn() };
    events = { once: vi.fn() };
    time = {
      delayedCall: (ms: number, run: () => void) => {
        const at = this.now + ms;
        this.timers.push({ at, run });
        return { getRemaining: () => Math.max(0, at - this.now) };
      },
      removeAllEvents: vi.fn(),
    };
    add = anything;
    load = anything;
    tweens = anything;
    cameras = anything;
    sound = anything;
  }
  return { default: new Proxy({ Scene }, { get: (t, k) => (k === "Scene" ? t.Scene : anything) }) };
});

const { KINDS, TargetRushScene } = await import("./TargetRushScene");
type Kind = keyof typeof KINDS;

let seq = 0;
beforeEach(() => inputAdapter.reset());

function startRound(playerCount = 4, durationMs = 10_000) {
  const scene = new TargetRushScene();
  const { timers, ...stub } = scene as unknown as {
    timers: { at: number; run: () => void }[];
    events: { once: ReturnType<typeof vi.fn> };
    time: { removeAllEvents: () => void };
  };
  const onRoundEnd = vi.fn<(scores: SceneScore[]) => void>();
  const players = Array.from({ length: playerCount }, (_, i) => ({
    id: `p${i + 1}`,
    name: `Player ${i + 1}`,
    color: "#7C8CFF",
  }));
  scene.registry.set("players", players);
  scene.registry.set("round", { durationMs, onRoundEnd });
  scene.init();
  scene.create();

  const clock = scene as unknown as { now: number };
  const run = (ms: number) => {
    for (let t = 0; t < ms; t += 16) {
      clock.now += 16;
      for (const due of timers.filter((x) => x.at <= clock.now)) {
        timers.splice(timers.indexOf(due), 1);
        due.run();
      }
      scene.update(clock.now, 16);
    }
  };
  /** Waits for a target of this kind, then fires `offset` radii to the right of its centre. */
  const shoot = (playerId: string, kind: Kind, offset = 0) => {
    const find = () => scene["targets"].find((t) => t.kind === kind);
    for (let i = 0; i < 400 && !find(); i++) run(16);
    const { x, rail, scale } = find()!;
    const { radius, foot } = KINDS[kind];
    const px = x * 1280 + offset * radius * scale;
    const py = rail.y * 720 - (foot - 128) * scale;
    const at = { x: (px / 1280) * 2 - 1, y: (py / 720) * 2 - 1 };
    inputAdapter.pushAction({ playerId, kind: "fire", seq: ++seq, ...at });
  };
  const scores = () => onRoundEnd.mock.calls[0]?.[0].map((s) => s.score);
  return { scene, stub, onRoundEnd, run, shoot, scores };
}

describe("TargetRushScene", () => {
  it.each(["normal", "bonus", "penalty"] as const)(
    "scores a %s target by its own points",
    (kind) => {
      const { run, shoot, scores } = startRound(1);
      shoot("p1", kind);
      run(10_100);
      expect(scores()).toEqual([KINDS[kind].points]);
    },
  );

  it.each(["normal", "bonus", "penalty"] as const)(
    "ignores a shot just outside a %s target",
    (kind) => {
      const { run, shoot, scores } = startRound(1);
      shoot("p1", kind, 1.05);
      run(10_100);
      expect(scores()).toEqual([0]);
    },
  );

  it.each([1, 2, 3, 4])("keeps a separate score for each of %i players", (count) => {
    const { run, shoot, scores } = startRound(count);
    for (let i = 1; i <= count; i++) {
      for (let shots = 0; shots < i; shots++) {
        shoot(`p${i}`, "normal");
        run(16);
      }
    }
    run(10_100);
    expect(scores()).toEqual([10, 20, 30, 40].slice(0, count));
  });

  it("gives a target to the first of two shots in the same frame", () => {
    const { run, shoot, scores } = startRound(2);
    shoot("p1", "bonus");
    shoot("p2", "bonus");
    run(10_100);
    expect(scores()).toEqual([30, 0]);
  });

  it("ends once, on time, and ignores later shots", () => {
    const { scene, run, shoot, onRoundEnd, scores } = startRound(1, 3_000);
    run(2_000);
    shoot("p1", "normal");
    run(900);
    expect(onRoundEnd).not.toHaveBeenCalled();
    run(200);
    scene["refillAt"] = 0; // a refill is due, but the round is over
    run(400);
    expect(scene["targets"]).toHaveLength(0);
    inputAdapter.pushAction({ playerId: "p1", kind: "fire", seq: ++seq, x: 0, y: 0 });
    run(3_000);
    expect(onRoundEnd).toHaveBeenCalledTimes(1);
    expect(scores()).toEqual([10]);
  });

  it("never overlaps targets and shows every kind within two seconds", () => {
    for (let round = 0; round < 50; round++) {
      const { scene, run } = startRound((round % 4) + 1);
      const seen = new Set<Kind>();
      for (let t = 0; t < 10_000; t += 16) {
        run(16);
        const targets = [...scene["targets"], ...scene["falling"]];
        const [spot] = scene["targets"];
        if (spot && t % 320 === 0) scene["drop"](spot, "hit");
        if (t < 2_000) targets.forEach((target) => seen.add(target.kind));
        for (const a of targets) {
          for (const b of targets) {
            if (a === b || a.rail !== b.rail) continue;
            const edges = KINDS[a.kind].radius * a.scale + KINDS[b.kind].radius * b.scale;
            expect(Math.abs(a.x - b.x) * 1280).toBeGreaterThan(edges);
          }
        }
      }
      expect(seen.size).toBe(3);
    }
  });

  it("still deals targets worth shooting when the gallery is full of penalties", () => {
    const { scene, run } = startRound(4);
    scene["deck"] = Array<Kind>(6).fill("penalty");
    run(1_500);
    expect(scene["targets"].some((target) => target.kind !== "penalty")).toBe(true);
  });

  it("deals far more bonus targets in the last quarter", () => {
    const { scene, run } = startRound(4, 40_000);
    const bonusShare = (ms: number) => {
      const before = new Set(scene["targets"]);
      const dealt = new Set<{ kind: Kind }>();
      for (let t = 0; t < ms; t += 16) {
        run(16);
        for (const target of scene["targets"]) if (!before.has(target)) dealt.add(target);
      }
      return [...dealt].filter((target) => target.kind === "bonus").length / dealt.size;
    };
    expect(bonusShare(29_900)).toBeLessThan(0.25);
    run(200);
    expect(bonusShare(9_800)).toBeGreaterThan(0.4);
  });

  it("removes its listener and timers on shutdown", () => {
    const { scene, stub } = startRound();
    const [, onShutdown] = stub.events.once.mock.calls[0];
    onShutdown();
    expect(scene.scale.off).toHaveBeenCalledTimes(1);
    expect(stub.time.removeAllEvents).toHaveBeenCalledTimes(1);
  });
});
