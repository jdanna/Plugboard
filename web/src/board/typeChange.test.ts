import { afterEach, describe, expect, it, vi } from "vitest";

const post = vi.fn();
vi.mock("../lib/api", () => ({ api: { post: (path: string, body: unknown) => post(path, body) } }));

const { confirmTypeChange, typeLossQuestion } = await import("./typeChange");

const field = { id: "f1", name: "Notes", type: "text" };
const label = (k: string) => ({ text: "Text", number: "Number" })[k] ?? k;
afterEach(() => post.mockReset());

describe("typeLossQuestion", () => {
  it("names the column, the two types and the count", () => {
    const q = typeLossQuestion("Notes", "Text", "Number", { type: "number", values: 4000, lost: 1250, lost_in_trash: 0, changed: 0 });
    expect(q.title).toBe("Change “Notes” from Text to Number?");
    expect(q.description).toBe("1,250 values of 4,000 cannot be kept in a Number column and will be deleted. This can't be undone.");
    expect(q.confirm).toBe("Delete 1,250 values and change");
    expect(q.danger).toBe(true);
  });

  it("says when every value goes, and how many are in the trash", () => {
    const q = typeLossQuestion("Notes", "Text", "Formula", { type: "formula", values: 3, lost: 3, lost_in_trash: 1, changed: 0 });
    expect(q.description).toBe("All 3 values (1 of them on items in the trash) cannot be kept in a Formula column and will be deleted. This can't be undone.");
    expect(typeLossQuestion("N", "Text", "Number", { type: "number", values: 5, lost: 1, lost_in_trash: 0, changed: 0 }).confirm).toBe("Delete 1 value and change");
  });
});

describe("a partial loss", () => {
  it("is named on its own and with lost values", () => {
    const only = typeLossQuestion("Tags", "Multiple select", "Single select", { type: "single_select", values: 9, lost: 0, lost_in_trash: 0, changed: 4 });
    expect(only.description).toBe("4 values lose part of their content. This can't be undone.");
    expect(only.confirm).toBe("Change type");
    const both = typeLossQuestion("N", "Text", "Number", { type: "number", values: 9, lost: 2, lost_in_trash: 0, changed: 1 });
    expect(both.description).toBe("2 values of 9 cannot be kept in a Number column and will be deleted. 1 value loses part of its content. This can't be undone.");
  });

  it("asks before the change", async () => {
    post.mockResolvedValue({ type: "single_select", values: 9, lost: 0, lost_in_trash: 0, changed: 4 });
    const no = vi.fn(async () => false);
    await expect(confirmTypeChange({ field, type: "single_select", config: {}, label, confirm: no })).resolves.toBe(false);
    expect(no).toHaveBeenCalledTimes(1);
  });
});

describe("confirmTypeChange", () => {
  it("asks nothing when no value is lost", async () => {
    post.mockResolvedValue({ type: "long_text", values: 10, lost: 0, lost_in_trash: 0, changed: 0 });
    const confirm = vi.fn();
    await expect(confirmTypeChange({ field, type: "long_text", config: {}, label, confirm })).resolves.toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledWith("/fields/f1/type-check", { type: "long_text", config: {} });
  });

  it("asks with the count when values are lost, and follows the answer", async () => {
    post.mockResolvedValue({ type: "number", values: 4, lost: 2, lost_in_trash: 0, changed: 0 });
    const no = vi.fn(async () => false);
    await expect(confirmTypeChange({ field, type: "number", config: { decimals: 0 }, label, confirm: no })).resolves.toBe(false);
    expect(no).toHaveBeenCalledWith(expect.objectContaining({ title: "Change “Notes” from Text to Number?", danger: true }));
    expect(post).toHaveBeenCalledWith("/fields/f1/type-check", { type: "number", config: { decimals: 0 } });
    const yes = vi.fn(async () => true);
    await expect(confirmTypeChange({ field, type: "number", config: {}, label, confirm: yes })).resolves.toBe(true);
  });

  it("passes on a refusal of the server, so the dialog shows it", async () => {
    post.mockRejectedValue(new Error("The primary column cannot be a Checkbox"));
    await expect(confirmTypeChange({ field, type: "checkbox", config: {}, label, confirm: vi.fn() })).rejects.toThrow("Checkbox");
  });
});
