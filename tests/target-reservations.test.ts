import { describe, expect, it } from "vitest";
import { TargetReservations } from "../src/broker/target-reservations.js";

describe("target reservations", () => {
  it("prevents a second agent and same-target mutations while permitting other targets", () => {
    const reservations = new TargetReservations();
    const releaseAgent = reservations.tryAgent("/work/a")!;
    expect(reservations.tryAgent("/work/b")).toBeUndefined();
    expect(reservations.tryMutation("/work/a")).toBeUndefined();
    const releaseOther = reservations.tryMutation("/work/b");
    expect(releaseOther).toBeTypeOf("function");
    releaseAgent();
    releaseOther!();
    expect(reservations.tryAgent("/work/a")).toBeTypeOf("function");
  });

  it("holds the target until every earlier mutation releases it", () => {
    const reservations = new TargetReservations();
    const first = reservations.tryMutation("/work/a")!;
    const second = reservations.tryMutation("/work/a")!;
    expect(reservations.tryAgent("/work/a")).toBeUndefined();
    first();
    first();
    expect(reservations.tryAgent("/work/a")).toBeUndefined();
    second();
    const agent = reservations.tryAgent("/work/a")!;
    expect(agent).toBeTypeOf("function");
    agent();
    agent();
    expect(reservations.tryMutation("/work/a")).toBeTypeOf("function");
  });

  it("claims atomically when independently scheduled operations race", async () => {
    const reservations = new TargetReservations();
    const [agent, mutation] = await Promise.all([
      Promise.resolve().then(() => reservations.tryAgent("/work/a")),
      Promise.resolve().then(() => reservations.tryMutation("/work/a")),
    ]);
    expect([agent, mutation].filter(Boolean)).toHaveLength(1);
    (agent ?? mutation)!();
  });

  it("rejects an empty target", () => {
    const reservations = new TargetReservations();
    expect(() => reservations.tryAgent("")).toThrow();
    expect(() => reservations.tryMutation("")).toThrow();
  });

  it("blocks overlapping roots in either direction without blocking sibling prefixes", () => {
    const reservations = new TargetReservations();
    const release = reservations.tryAgent('/work/repo')!;
    expect(reservations.tryMutation('/work/repo/sub')).toBeUndefined();
    expect(reservations.tryMutation('/work')).toBeUndefined();
    expect(reservations.tryMutation('/work/repository')).toBeTypeOf('function');
    release();
    const mutation = reservations.tryMutation('/work/repo/sub')!;
    expect(reservations.tryAgent('/work/repo')).toBeUndefined();
    mutation();
  });
});
