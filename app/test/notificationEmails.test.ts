/** The "was updated" email after a merge (services/notifications.ts `mergeChanges`, `undoneChange`) and the hourly limits
 *  of notification emails (`takeMail`). */
import { describe, expect, it } from "vitest";
import { ROW_UPDATED, domainEvent } from "../src/services/events";
import {
  DIGEST_JOB, MAIL_COUNTS_META, MAIL_PER_CUSTOMER_HOUR, MAIL_PER_RECIPIENT_HOUR, mergeChanges, sendDigests, notifyAddedToWorkspace, notifyEvent, setPrefs, takeMail, undoneChange,
} from "../src/services/notifications";
import { ctx, db, seed } from "./rowQueryWorld";

const mailOn = () => {
  Object.assign(ctx.env, { MAIL_FROM: "app@x.test", EMAIL: {} });
  Object.assign(ctx.tenant, { slug: "acme", origin: "https://acme.example" });
};
const queued = () => db.raw<{ payload: { to: string; text: string } }>("SELECT payload FROM job WHERE kind = 'send_email' ORDER BY id")
  .map((j) => (typeof j.payload === "string" ? JSON.parse(j.payload) : j.payload) as { to: string; text: string });

describe("the merged update email", () => {
  it("keeps the first old value of a column that changed twice", () => {
    const merged = mergeChanges(
      [{ field_id: "a", field_name: "Status", old: "o1", new: "o2", old_text: "Open", new_text: "Done" }],
      [{ field_id: "a", field_name: "Status", old: "o2", new: "o1", old_text: "Done", new_text: "Open" }]);
    expect(merged).toEqual([{ field_id: "a", field_name: "Status", old: "o1", new: "o1", old_text: "Open", new_text: "Open" }]);
    expect(undoneChange(merged[0])).toBe(true);
  });

  it("keeps a change that did not go back", () => {
    const merged = mergeChanges(
      [{ field_id: "a", field_name: "Status", old: "o1", new: "o2", old_text: "Open", new_text: "Doing" }],
      [{ field_id: "a", field_name: "Status", old: "o2", new: "o3", old_text: "Doing", new_text: "Done" }]);
    expect(merged[0]).toMatchObject({ old: "o1", new: "o3", old_text: "Open", new_text: "Done" });
    expect(undoneChange(merged[0])).toBe(false);
  });

  it("sends no email when every change went back to its start value", () => {
    mailOn();
    const w = seed(5);
    const [editor, watcher] = w.users;
    db.update("row", { data: { ...(db.get<{ data: Record<string, unknown> }>("row", w.rows[0])!.data), [w.f.owner]: [watcher] } }, "id = ?", w.rows[0]);
    setPrefs(ctx, watcher, { email: { assigned_update: true } });
    const event = (changes: Record<string, unknown>[]) => domainEvent({ type: ROW_UPDATED, workspace_id: w.ws, board_id: w.main.id, row_id: w.rows[0],
      actor: { type: "user", user_id: editor, label: "Ana", depth: 0 } as never, data: { changes } });
    const back = { field_id: w.f.status, field_name: "Status", field_type: "single_select", old: "x", new: "x", old_text: "Open", new_text: "Open" };
    expect(notifyEvent(ctx, event([back]))).toBe(0);
    expect(queued()).toHaveLength(0);
    const real = { field_id: w.f.name, field_name: "Name", field_type: "text", old: "A", new: "B", old_text: "A", new_text: "B" };
    expect(notifyEvent(ctx, event([back, real]))).toBe(1);
    const mails = queued();
    expect(mails).toHaveLength(1);
    expect(mails[0].text).toContain("Name: A → B");
    expect(mails[0].text).not.toContain("Status:");
  });
});

describe("the hourly limits of notification emails", () => {
  const T = Date.parse("2026-12-12T10:05:00.000Z");

  it("takes 30 emails an hour for one person, then holds back and counts", () => {
    for (let i = 0; i < MAIL_PER_RECIPIENT_HOUR; i++) expect(takeMail(ctx, "u1", T + i)).toEqual({ ok: true, held: 0 });
    expect(takeMail(ctx, "u1", T + 100).ok).toBe(false);
    expect(takeMail(ctx, "u1", T + 101).ok).toBe(false);
    // Another person is not affected.
    expect(takeMail(ctx, "u2", T + 102)).toEqual({ ok: true, held: 0 });
    // The next hour: the first email names the two held back, once.
    expect(takeMail(ctx, "u1", T + 3_600_000)).toEqual({ ok: true, held: 2 });
    expect(takeMail(ctx, "u1", T + 3_600_001)).toEqual({ ok: true, held: 0 });
  });

  it("takes 1,000 emails an hour for the whole customer", () => {
    let ok = 0;
    for (let i = 0; i < MAIL_PER_CUSTOMER_HOUR + 50; i++) ok += takeMail(ctx, `p${i % 100}`, T).ok ? 1 : 0;
    expect(ok).toBe(MAIL_PER_CUSTOMER_HOUR);
    expect(db.meta<{ warned: boolean }>(MAIL_COUNTS_META)!.warned).toBe(true);
    expect(takeMail(ctx, "p0", T + 3_600_000).ok).toBe(true);
  });

  it("queues at most 30 emails to one person, and the next allowed email has the digest line", () => {
    mailOn();
    const w = seed(2);
    const person = w.users[1];
    setPrefs(ctx, person, { email: { workspace_added: true } });
    for (let i = 0; i < MAIL_PER_RECIPIENT_HOUR + 5; i++) notifyAddedToWorkspace(ctx, person, { name: "W" }, "Ana");
    expect(queued()).toHaveLength(MAIL_PER_RECIPIENT_HOUR);
    // Move the counts to an earlier hour: the limit starts again.
    const c = db.meta<Record<string, unknown>>(MAIL_COUNTS_META)!;
    db.setMeta(MAIL_COUNTS_META, { ...c, hour: "2000-01-01T00" });
    notifyAddedToWorkspace(ctx, person, { name: "W" }, "Ana");
    const mails = queued();
    expect(mails).toHaveLength(MAIL_PER_RECIPIENT_HOUR + 1);
    expect(mails.at(-1)!.text).toContain("5 more notifications");
    expect(mails[0].text).not.toContain("more notification");
  });

  it("sends the held-back count at the start of the next hour when no later email comes", () => {
    mailOn();
    const w = seed(2);
    const person = w.users[1];
    for (let i = 0; i < MAIL_PER_RECIPIENT_HOUR + 3; i++) takeMail(ctx, person, T + i);
    // One digest job for the hour, due just after the hour ends.
    const jobs = db.raw<{ run_at: string }>("SELECT run_at FROM job WHERE kind = ?", DIGEST_JOB);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].run_at > "2026-12-12T11:00:00.000Z").toBe(true);
    expect(sendDigests(ctx, Date.parse("2026-12-12T11:00:06.000Z"))).toBe(1);
    const mails = queued();
    expect(mails).toHaveLength(1);
    expect(mails[0].text).toContain("3 more notifications");
    expect(db.meta<{ held: Record<string, number> }>(MAIL_COUNTS_META)!.held).toEqual({});
    // Nothing held: the job sends nothing.
    expect(sendDigests(ctx, Date.parse("2026-12-12T12:00:06.000Z"))).toBe(0);
  });
});
