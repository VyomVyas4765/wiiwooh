import Phaser from "phaser";
import type { ActionRelay } from "@wiiwooh/shared";
import { inputAdapter, type PointerState } from "../systems/InputAdapter";
import type { ScenePlayer } from "../types";
import { GameScene } from "./GameScene";

/** radius = visible edge, foot = where it stands: pixels in the 256px sprites, centred on 128. */
export const KINDS = {
  normal: { points: 10, radius: 103, foot: 244, lifeMs: 4500, sound: "hit" },
  bonus: { points: 30, radius: 79, foot: 207, lifeMs: 3000, sound: "bonus" },
  penalty: { points: -20, radius: 97, foot: 223, lifeMs: 2500, sound: "penalty" },
} as const;
type Kind = keyof typeof KINDS;

/** Dealt like cards, so every hand has a bonus and a penalty. The last quarter is a gold rush. */
const DECK: Kind[] = ["normal", "normal", "normal", "bonus", "penalty"];
const RUSH_DECK: Kind[] = ["normal", "normal", "bonus", "bonus", "bonus", "penalty"];
const RUSH_FROM = 0.75;

/** The rails painted on background.png (y as a fraction of its height) and which way they run. */
const RAILS = [
  { y: 0.384, dir: 1 },
  { y: 0.704, dir: -1 },
  { y: 0.95, dir: 1 },
];

/** Each seat has its own outline, as in the host design, so colour is not the only cue. */
const SEATS = [
  { sides: 32, turn: 0 }, // P1 circle
  { sides: 3, turn: -90 }, // P2 triangle
  { sides: 4, turn: 0 }, // P3 diamond
  { sides: 4, turn: 45 }, // P4 square
];

const SIZES = [0.44, 0.52, 0.62]; // sprite scales: small, medium, big
const SPEED = 0.028; // screen widths per second, half as fast again by the end of the round
const GAP = 0.115; // spacing on a rail in screen widths: wider than the biggest target
const REFILL_MS = 120;
const ROOM = 5; // good targets up at once: enough to always deal a full hand
const DARK = 0x0e111b; // edge around shapes and text, so they stay clear of any target
const TEXT = {
  fontFamily: '"Plus Jakarta Sans", system-ui, sans-serif',
  fontStyle: "bold",
  color: "#ffffff",
  stroke: "#0e111b",
  strokeThickness: 8,
  align: "center",
  resolution: 2,
};

type Point = { x: number; y: number };
type Target = {
  kind: Kind;
  rail: (typeof RAILS)[number];
  x: number;
  scale: number;
  sprite: Phaser.GameObjects.Image;
};
type Seat = {
  score: number;
  pointer?: PointerState;
  previous?: PointerState;
  reticle: Phaser.GameObjects.Container;
  card: Phaser.GameObjects.Container;
  scoreText: Phaser.GameObjects.Text;
};

const pick = <T>(list: T[]) => list[Math.floor(Math.random() * list.length)];

export class TargetRushScene extends GameScene {
  private targets: Target[] = [];
  private falling: Target[] = [];
  private seats = new Map<string, Seat>();
  private deck: Kind[] = [];
  private rush = false;
  private refillAt = 0;
  private timer!: Phaser.Time.TimerEvent;
  private clock!: Phaser.GameObjects.Text;
  private backdrop!: Phaser.GameObjects.Image;
  private W = 1280;
  private H = 720;

  constructor() {
    super("TargetRush");
  }

  preload() {
    this.load.setPrefix("rush-").setPath("/assets/target-rush").image("background");
    this.load.setPath("/assets/target-rush/sprites").image("fire-flash");
    for (const kind of Object.keys(KINDS)) {
      for (const state of ["", "-hit", "-miss"]) this.load.image(`target-${kind}${state}`);
    }
    this.load.setPath("/assets/target-rush/audio");
    for (const name of ["fire", "hit", "bonus", "penalty", "tick", "round-end"]) {
      this.load.audio(name, `${name}.ogg`);
    }
  }

  create() {
    this.targets = [];
    this.falling = [];
    this.deck = [];
    this.rush = false;
    this.refillAt = 0;
    this.backdrop = this.add.image(0, 0, "rush-background").setOrigin(0);
    this.clock = this.add.text(0, 6, "", { ...TEXT, fontSize: "34px" }).setOrigin(0.5, 0);
    this.seats = new Map(this.players.map((player, i) => [player.id, this.addSeat(player, i)]));
    this.layout();

    inputAdapter.drainActions(); // shots fired before the round do not count
    this.timer = this.time.delayedCall(this.durationMs, () => this.finish());
    this.scale.on(Phaser.Scale.Events.RESIZE, this.layout, this);
    this.events.once(Phaser.Scenes.Events.SHUTDOWN, () => {
      this.scale.off(Phaser.Scale.Events.RESIZE, this.layout, this);
      this.time.removeAllEvents();
      this.tweens.killAll();
    });
  }

  update(_time: number, delta: number) {
    const left = this.timer.getRemaining();
    const elapsed = this.durationMs - left;
    const pace = 1 + elapsed / this.durationMs / 2;

    if (!this.rush && elapsed >= this.durationMs * RUSH_FROM) {
      this.rush = true;
      this.deck = [];
      for (const target of this.targets) this.drop(target, "miss"); // the whole gallery flips over
      this.fade(this.banner("GOLD RUSH!", "#fbbf24"), { scale: 1.3 }, 1200);
    }

    for (const target of this.targets) {
      target.x += (target.rail.dir * SPEED * pace * delta) / 1000;
      target.sprite.setPosition(target.x * this.W, target.rail.y * this.H);
    }

    const actions = inputAdapter.drainActions();
    if (left > 0) {
      for (const action of actions) if (action.kind === "fire") this.shoot(action);
      // Penalties are left standing, so they must not use up the room for targets worth shooting
      const good = this.targets.filter((t) => t.kind !== "penalty").length;
      if (elapsed >= this.refillAt && good < ROOM) this.spawn(elapsed);
    }

    for (const [id, seat] of this.seats) {
      const pointer = inputAdapter.getPointer(id);
      seat.reticle.setVisible(!!pointer).setAlpha(inputAdapter.isStale(id) ? 0.35 : 1);
      if (pointer) seat.reticle.copyPosition(this.toWorld(this.predict(seat, pointer)));
    }
    this.showTime(Math.ceil(left / 1000));
  }

  /** Pointers arrive about 30 times a second, so carry on along the last movement in between. */
  private predict(seat: Seat, pointer: PointerState): Point {
    if (pointer !== seat.pointer) {
      seat.previous = seat.pointer ?? pointer;
      seat.pointer = pointer;
    }
    const last = seat.previous ?? pointer;
    const dx = pointer.x - last.x;
    const dy = pointer.y - last.y;
    const age = performance.now() - pointer.t;
    if (age > 100) return pointer;
    const steady = Math.min(1, Math.hypot(dx, dy) / 0.04); // a shaky hand makes tiny steps: ignore those
    const ahead = (steady * Math.min(age, 40)) / Math.max(pointer.t - last.t, 16);
    return { x: pointer.x + dx * ahead, y: pointer.y + dy * ahead };
  }

  /** Pointer space (-1..1) to world pixels. */
  private toWorld({ x, y }: Point): Point {
    return { x: ((x + 1) / 2) * this.W, y: ((y + 1) / 2) * this.H };
  }

  /** Zooming the camera keeps every size in this file in 1280x720 pixels, whatever the window. */
  private layout() {
    const { width, height } = this.scale;
    const zoom = Math.min(width / 1280, height / 720);
    this.cameras.main.setOrigin(0).setZoom(zoom);
    this.W = width / zoom;
    this.H = height / zoom;
    this.backdrop.setDisplaySize(this.W, this.H);
    this.clock.setX(this.W / 2);
    let i = 0;
    for (const { card } of this.seats.values()) {
      card.setPosition((this.W * (i++ + 0.5)) / this.seats.size - 90, this.H * 0.976);
    }
  }

  private showTime(seconds: number) {
    const text = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
    if (text === this.clock.text) return;
    this.clock.setText(text);
    if (seconds < 1 || seconds > 3) return;
    this.clock.setColor("#f87171");
    this.play("tick");
  }

  private spawn(elapsed: number) {
    const rail = pick(RAILS);
    const start = 0.06 + Math.random() * 0.6; // leaves room to slide before the far end
    const x = rail.dir > 0 ? start : 1 - start;
    // Falling targets still hold their spot, so a double tap never lands on a fresh penalty
    const standing = [...this.targets, ...this.falling];
    if (standing.some((t) => t.rail === rail && Math.abs(t.x - x) < GAP)) return; // retry next frame
    this.refillAt = elapsed + REFILL_MS;

    if (!this.deck.length) this.deck = [...(this.rush ? RUSH_DECK : DECK)];
    const [kind] = this.deck.splice(Math.floor(Math.random() * this.deck.length), 1);
    const { foot, lifeMs } = KINDS[kind];
    const scale = pick(SIZES);
    const sprite = this.add
      .image(x * this.W, rail.y * this.H, `rush-target-${kind}`)
      .setOrigin(0.5, foot / 256)
      .setScale(scale, 0)
      .setDepth(1);
    const target = { kind, rail, x, scale, sprite };
    this.targets.push(target);
    this.tweens.add({ targets: sprite, scaleY: scale, duration: 180, ease: "Back.easeOut" });
    this.time.delayedCall(lifeMs, () => this.drop(target, "miss"));
  }

  /** Takes a target out of play, then folds it back down onto its rail. */
  private drop(target: Target, state: "hit" | "miss") {
    if (!this.targets.includes(target)) return; // already shot
    this.targets = this.targets.filter((t) => t !== target);
    this.falling.push(target);
    const { sprite, kind, scale } = target;
    this.tweens.killTweensOf(sprite);
    sprite.setTexture(`rush-target-${kind}-${state}`).setScale(scale);
    this.tweens.add({ targets: sprite, scaleY: 0, delay: 140, duration: 160 });
    this.time.delayedCall(300, () => {
      this.falling = this.falling.filter((t) => t !== target);
      sprite.destroy();
    });
  }

  private shoot(action: ActionRelay & Point) {
    const player = this.players.find((p) => p.id === action.playerId);
    const seat = this.seats.get(action.playerId);
    if (!player || !seat) return;

    const { x, y } = this.toWorld(action);
    this.play("fire");
    const flash = this.add.image(x, y, "rush-fire-flash").setScale(0.2).setDepth(2);
    this.fade(flash, { scale: 0.4 }, 160);
    this.bump(seat.reticle);

    const target = this.targets.find(({ kind, rail, x: tx, scale }) => {
      const { radius, foot } = KINDS[kind];
      const centreY = rail.y * this.H - (foot - 128) * scale;
      return Math.hypot(x - tx * this.W, y - centreY) <= radius * scale;
    });
    if (!target) return;

    const { points, sound } = KINDS[target.kind];
    seat.score += points;
    this.bump(seat.scoreText.setText(`${seat.score}`));
    this.play(sound);
    this.drop(target, "hit");
    const popup = this.add
      .text(x, y - 60, points > 0 ? `+${points}` : `${points}`, {
        ...TEXT,
        fontSize: "34px",
        color: player.color,
      })
      .setOrigin(0.5)
      .setDepth(4);
    this.fade(popup, { y: y - 110 }, 700);
  }

  private finish() {
    const scores = this.players.map((p) => ({
      playerId: p.id,
      score: this.seats.get(p.id)?.score ?? 0,
    }));
    const best = Math.max(...scores.map((s) => s.score));
    const winners = this.players.filter((_, i) => scores[i].score === best);
    const names = winners.map((p) => p.name).join(" & ");
    const tie = winners.length > 1;
    for (const target of this.targets) this.drop(target, "miss");
    this.play("round-end");
    const result = `${names} ${tie ? "tie" : "wins"} with ${best}`;
    this.banner(`Time's up!\n${result}`, tie ? undefined : winners[0]?.color);
    this.endRound(scores);
  }

  private banner(text: string, color = "#ffffff") {
    const style = { ...TEXT, color, fontSize: "56px", wordWrap: { width: 1100 } };
    return this.add
      .text(this.W / 2, this.H / 2, text, style)
      .setOrigin(0.5)
      .setDepth(4);
  }

  private addSeat(player: ScenePlayer, index: number): Seat {
    const color = this.colorOf(player);
    const style = { ...TEXT, color: player.color, fontSize: "22px" };
    const dot = this.add.circle(0, 0, 3, color);
    const ticks = [-35, 35].flatMap((d) => [
      this.add.rectangle(d, 0, 14, 7, color).setStrokeStyle(2.5, DARK),
      this.add.rectangle(0, d, 7, 14, color).setStrokeStyle(2.5, DARK),
    ]);
    const tag = this.add.text(28, 18, `P${index + 1}`, { ...style, fontSize: "16px" });
    const reticle = this.add
      .container(0, 0, [...ticks, this.outline(player, index, 24), dot, tag])
      .setDepth(3);

    const name = this.add.text(20, 0, player.name, style).setOrigin(0, 0.5);
    name.setScale(Math.min(1, 180 / name.width)); // the widest names still fit their slot
    const scoreText = this.add
      .text(28 + name.displayWidth, 0, "0", { ...TEXT, fontSize: "26px" })
      .setOrigin(0, 0.5);
    const card = this.add
      .container(0, 0, [this.outline(player, index, 10), name, scoreText])
      .setDepth(3);
    return { score: 0, reticle, card, scoreText };
  }

  /** The seat's shape in the player's colour. */
  private outline(player: ScenePlayer, index: number, radius: number) {
    const { sides, turn } = SEATS[index];
    const points = Array.from({ length: sides }, (_, i) => {
      const angle = ((turn + (360 / sides) * i) * Math.PI) / 180;
      return new Phaser.Math.Vector2(Math.cos(angle) * radius, Math.sin(angle) * radius);
    });
    const shape = this.add.graphics();
    shape.lineStyle(9, DARK).strokePoints(points, true, true);
    return shape.lineStyle(4, this.colorOf(player)).strokePoints(points, true, true);
  }

  private colorOf(player: ScenePlayer) {
    return Phaser.Display.Color.HexStringToColor(player.color).color;
  }

  /** Recoil on a reticle, or a pop on a score. */
  private bump(target: Phaser.GameObjects.GameObject) {
    this.tweens.add({ targets: target, scale: { from: 1.3, to: 1 }, duration: 150 });
  }

  private fade(target: Phaser.GameObjects.GameObject, to: object, duration: number) {
    const onComplete = () => target.destroy();
    this.tweens.add({ targets: target, alpha: 0, duration, onComplete, ...to });
  }

  private play(name: string) {
    this.sound.play(`rush-${name}`, { volume: 0.5 });
  }
}
