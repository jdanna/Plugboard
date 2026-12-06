import { describe, expect, it } from "vitest";
import { canWrite, stepAvailable, writableConnection, writableLabels } from "./integrations";
import type { Connection, ProviderMeta, SettingMeta, StepMeta } from "./types";

const conn = (provider: string, read_only: boolean, more: Partial<Connection> = {}) =>
  ({ id: provider + read_only, provider, read_only, status: "connected", usable: true, ...more }) as Connection;
const step = (settings: Partial<SettingMeta>[]) => ({ key: "s", label: "S", settings }) as StepMeta;

describe("steps offered by connections", () => {
  const create = step([{ key: "field_id", type: "record_column", provider: "paddle", writes: true }]);
  const read = step([{ key: "field_id", type: "record_column", provider: "paddle" }]);
  it("offers a service's steps only with a signed-in connection to it the member may use", () => {
    expect(stepAvailable(read, [conn("paddle", false)])).toBe(true);
    expect(stepAvailable(read, [])).toBe(false);
    expect(stepAvailable(read, undefined)).toBe(false);
    expect(stepAvailable(read, [conn("quickbooks", false)])).toBe(false);
    expect(stepAvailable(read, [conn("paddle", false, { status: "pending" })])).toBe(false);
    expect(stepAvailable(read, [conn("paddle", false, { status: "needs_reauth" })])).toBe(false);
    expect(stepAvailable(read, [conn("paddle", false, { usable: false })])).toBe(false);
    expect(stepAvailable(read, [conn("paddle", false, { status: "pending" }), conn("paddle", true)])).toBe(true);
    expect(stepAvailable(step([{ key: "x", type: "text" }]), [])).toBe(true);
  });
  it("offers a service's connection-only steps (Slack's) only while one of its connections works", () => {
    const post = step([{ key: "connection_id", type: "integration", provider: "slack", writes: true }]);
    expect(stepAvailable(post, [conn("slack", false)])).toBe(true);
    expect(stepAvailable(post, [conn("paddle", false)])).toBe(false);
    expect(stepAvailable(post, [conn("slack", false, { status: "pending" })])).toBe(false);
    expect(stepAvailable(post, [conn("slack", false, { status: "needs_reauth" })])).toBe(false);  // its token was refused
  });
  it("hides steps that write when every connection they could use is read-only", () => {
    expect(stepAvailable(create, [conn("paddle", true), conn("quickbooks", false)])).toBe(false);
    expect(stepAvailable(create, [conn("paddle", true), conn("paddle", false)])).toBe(true);
    expect(stepAvailable(read, [conn("paddle", true)])).toBe(true);
    expect(stepAvailable(step([{ key: "c", type: "integration", writes: true }]), [conn("paddle", true), conn("quickbooks", true)])).toBe(false);
    expect(stepAvailable(step([{ key: "c", type: "integration", writes: true }]), [conn("paddle", true), conn("quickbooks", false)])).toBe(true);
  });
  it("leaves read-only connections out of settings that write", () => {
    expect(writableConnection(create.settings[0], conn("paddle", true))).toBe(false);
    expect(writableConnection(read.settings[0], conn("paddle", true))).toBe(true);
    expect(writableConnection(create.settings[0], undefined)).toBe(true);
  });

  // A connection whose credentials may change only some kinds of record (`writable`, from `Provider.write_access`).
  const contactsOnly = (more: Partial<Connection> = {}) => conn("scope", false, { writable: ["Contact"], ...more });
  it("offers steps that write only through connections whose credentials may change what they change", () => {
    const createContact = step([{ key: "field_id", type: "record_column", provider: "scope", writes: true, entities: ["Contact"] }]);
    const createScope = step([{ key: "field_id", type: "record_column", provider: "scope", writes: true, entities: ["Scope"] }]);
    const either = step([{ key: "field_id", type: "record_column", provider: "scope", writes: true, entities: ["Scope", "Contact"] }]);
    expect(stepAvailable(createContact, [contactsOnly()])).toBe(true);
    expect(stepAvailable(createScope, [contactsOnly()])).toBe(false);
    expect(stepAvailable(either, [contactsOnly()])).toBe(true);
    expect(stepAvailable(createContact, [contactsOnly({ writable: [] })])).toBe(false);
    expect(stepAvailable(createContact, [contactsOnly({ read_only: true })])).toBe(false);
    expect(stepAvailable(createScope, [conn("scope", false, { writable: null })])).toBe(true);  // null: whatever the provider can
    expect(stepAvailable(step([{ key: "field_id", type: "record_column", provider: "scope", entities: ["Scope"] }]), [contactsOnly()])).toBe(true);
  });
  it("checks a connection-only step's write target", () => {
    const post = step([{ key: "connection_id", type: "integration", provider: "slack", writes: true, writes_to: "messages" }]);
    expect(stepAvailable(post, [conn("slack", false, { writable: ["messages"] })])).toBe(true);
    expect(stepAvailable(post, [conn("slack", false, { writable: [] })])).toBe(false);
    expect(stepAvailable(post, [conn("slack", false, { writable: null })])).toBe(true);
    // A step naming no target is held back by read-only alone.
    expect(stepAvailable(step([{ key: "c", type: "integration", provider: "slack", writes: true }]), [conn("slack", false, { writable: [] })])).toBe(true);
  });
  it("leaves out record columns whose kind the connection can't change", () => {
    const setting = { key: "field_id", type: "record_column", writes: true } as SettingMeta;
    expect(writableConnection(setting, contactsOnly(), "Contact")).toBe(true);
    expect(writableConnection(setting, contactsOnly(), "Scope")).toBe(false);
    expect(canWrite(contactsOnly(), undefined)).toBe(true);
    expect(canWrite(contactsOnly({ read_only: true }), "Contact")).toBe(false);
  });
  it("names what a connection may change", () => {
    const p = { entities: [{ key: "Contact", label: "Contact" }, { key: "Scope", label: "Scope" }], write_targets: [{ key: "notes", label: "Notes" }] } as unknown as ProviderMeta;
    expect(writableLabels(p, contactsOnly({ writable: ["Contact", "notes"] }))).toEqual(["Contact", "Notes"]);
    expect(writableLabels(p, contactsOnly({ writable: [] }))).toEqual([]);
    expect(writableLabels(p, conn("scope", false, { writable: null }))).toBeNull();
  });
});
