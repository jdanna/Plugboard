// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import type { BackupSnapshot } from "../../lib/types";

vi.mock("../../edition", () => ({ noteResponse: () => {} }));
const { keepManifests } = await import("./BackupSnapshots");

const snap = (id: string, manifest: unknown = null) => ({ id, manifest }) as unknown as BackupSnapshot;

describe("keepManifests", () => {
  it("keeps what an open snapshot holds when the list is read again", () => {
    const old = [snap("a", { workspaces: [] }), snap("b")];
    const next = keepManifests([snap("a"), snap("b"), snap("c")], old);
    expect(next.map((s) => s.manifest)).toEqual([{ workspaces: [] }, null, null]);
  });
  it("takes a new manifest over the old one, and the list as it is without an old one", () => {
    expect(keepManifests([snap("a", { n: 2 })], [snap("a", { n: 1 })])[0].manifest).toEqual({ n: 2 });
    const list = [snap("a")];
    expect(keepManifests(list, undefined)).toBe(list);
  });
});
