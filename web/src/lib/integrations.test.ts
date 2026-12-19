import { describe, expect, it } from "vitest";
import {
  availableProviders, chosenFilters, filterContext, canPick, canWrite, connectFields, limitedAccess, limitedFolderHint, missingCredential, platformApp, providerToConnect, serverApp,
  settingsFields, shownValues,
  stepAvailable, writableConnection, writableLabels,
} from "./integrations";
import type { Connection, Meta, ProviderMeta, SettingMeta, StepMeta } from "./types";
import { forecast, POLL_CHOICES, pollChoices, pollLabel } from "./syncForecast";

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

describe("the server's OAuth app", () => {
  const field = (key: string, more: Partial<SettingMeta> = {}) => ({ key, type: "text", label: key, ...more }) as SettingMeta;
  const qbo = (more: Record<string, unknown> = {}) => ({
    key: "quickbooks", label: "QuickBooks", oauth: true, multiple_connections: false, entities: [], write_targets: [],
    credential_fields: [
      field("client_id", { required: true }), field("client_secret", { required: true, secret: true }),
      field("environment", { type: "select", options: ["sandbox", "production"], required: true }),
      field("webhook_verifier", { secret: true, after_connect: true }), field("income_account", { after_connect: true }),
    ], ...more,
  }) as unknown as ProviderMeta;
  const dropbox = (more: Record<string, unknown> = {}) => ({
    key: "dropbox", label: "Dropbox", oauth: true, multiple_connections: true, entities: [], write_targets: [],
    credential_fields: [field("client_id", { required: true }), field("client_secret", { required: true, secret: true }), field("upload_folder")],
    ...more,
  }) as unknown as ProviderMeta;
  const keys = (fields: SettingMeta[]) => fields.map((f) => f.key);

  it("treats an absent flag as false (an older server)", () => {
    expect(serverApp(qbo())).toBe(false);
    expect(serverApp(qbo({ server_app: true }))).toBe(true);
    expect(serverApp(qbo({ server_app: true, oauth: false }))).toBe(false);
    expect(serverApp(undefined)).toBe(false);
    expect(platformApp(conn("quickbooks", false))).toBe(false);
    expect(platformApp(conn("quickbooks", false, { platform_app: true } as Partial<Connection>))).toBe(true);
    expect(platformApp(undefined)).toBe(false);
  });
  // What /meta sends with the platform's app: the app's fields stop being required.
  const optional = (p: ProviderMeta) => ({ ...p, credential_fields: p.credential_fields.map((f) => ({ ...f, required: false })) });
  it("asks only for what applies before the sign-in, and none of the app's fields with the server's app", () => {
    expect(keys(connectFields(qbo(), false))).toEqual(["client_id", "client_secret", "environment"]);
    expect(keys(connectFields(optional(qbo({ server_app: true })), false))).toEqual([]);
    expect(keys(connectFields(optional(qbo({ server_app: true })), true))).toEqual(["client_id", "client_secret", "environment"]);
    // The Worker's own keys (self-hosted) give no environment: the admin still picks it.
    expect(keys(connectFields(qbo({ server_app: true }), false))).toEqual(["environment"]);
    expect(keys(connectFields(dropbox({ server_app: true }), false))).toEqual(["upload_folder"]);
    expect(keys(connectFields(dropbox(), false))).toEqual(["client_id", "client_secret", "upload_folder"]);
  });
  it("asks for no key of a GitHub App when the server supplies the app", () => {
    const fields = ["app_id", "app_slug", "client_id", "client_secret", "private_key", "webhook_secret"];
    const github = (server: boolean) =>
      ({ key: "github", oauth: true, server_app: server,
        credential_fields: fields.map((key) => ({ key, type: "text", label: key, required: !server && key !== "webhook_secret" })) }) as unknown as ProviderMeta;
    expect(keys(connectFields(github(true), false))).toEqual([]);
    expect(keys(connectFields(github(true), true))).toEqual(fields);
    expect(keys(connectFields(github(false), false))).toEqual(fields);
  });
  it("checks and sends only the fields shown", () => {
    const simple = connectFields(optional(qbo({ server_app: true })), false);
    const defaults = { environment: "sandbox" };
    expect(missingCredential(simple, defaults)).toBe(false);
    expect(shownValues(simple, defaults)).toEqual({});
    expect(missingCredential(connectFields(qbo({ server_app: true }), false), {})).toBe(true);  // the environment
    const own = connectFields(qbo({ server_app: true }), true);
    expect(missingCredential(own, defaults)).toBe(true);
    expect(missingCredential(own, { ...defaults, client_id: "a", client_secret: " " })).toBe(true);
    expect(missingCredential(own, { ...defaults, client_id: "a", client_secret: "b" })).toBe(false);
    const box = connectFields(dropbox({ server_app: true }), false);
    expect(shownValues(box, { upload_folder: "/Up", client_id: "x" })).toEqual({ upload_folder: "/Up" });
  });
  it("hides the app's fields in the settings of a connection on the platform's app", () => {
    const own = conn("quickbooks", false);
    const platform = conn("quickbooks", false, { platform_app: true } as Partial<Connection>);
    expect(keys(settingsFields(qbo({ server_app: true }), own))).toEqual(["client_id", "client_secret", "environment", "webhook_verifier", "income_account"]);
    expect(keys(settingsFields(qbo({ server_app: true }), platform))).toEqual(["income_account"]);
    expect(keys(settingsFields(dropbox(), conn("dropbox", false, { platform_app: true } as Partial<Connection>)))).toEqual(["upload_folder"]);
    expect(settingsFields(undefined, platform)).toEqual([]);
  });
  it("opens ?connect= only for a provider the workspace can connect now, and only for an admin", () => {
    const meta = { integrations: [qbo(), dropbox()] } as unknown as Meta;
    expect(providerToConnect("quickbooks", meta, [], true)?.key).toBe("quickbooks");
    expect(providerToConnect("quickbooks", meta, [], false)).toBeNull();
    expect(providerToConnect("quickbooks", meta, [conn("quickbooks", false)], true)).toBeNull();  // one per workspace
    expect(providerToConnect("dropbox", meta, [conn("dropbox", false)], true)?.key).toBe("dropbox");  // may connect several
    expect(providerToConnect("nope", meta, [], true)).toBeNull();
    expect(providerToConnect(null, meta, [], true)).toBeNull();
    expect(availableProviders(meta, [conn("quickbooks", false)]).map((p) => p.key)).toEqual(["dropbox"]);
  });
});

describe("a connection with limited access, and the service's file picker", () => {
  const drive = (more: Partial<Connection> = {}) => conn("gdrive", false, more);
  it("limited: only what the server says; an older server says nothing", () => {
    expect(limitedAccess(drive({ limited: true }))).toBe(true);
    expect(limitedAccess(drive({ limited: false }))).toBe(false);
    expect(limitedAccess(drive())).toBe(false);
    expect(limitedAccess(undefined)).toBe(false);
  });
  it("the picker opens only for a connected connection that has one and that the member may use", () => {
    expect(canPick(drive({ picker: true }))).toBe(true);
    expect(canPick(drive({ picker: true, read_only: true }))).toBe(true); // choosing a file changes nothing in the service
    expect(canPick(drive({ picker: false }))).toBe(false);
    expect(canPick(drive())).toBe(false);
    expect(canPick(drive({ picker: true, usable: false }))).toBe(false);
    expect(canPick(drive({ picker: true, status: "needs_reauth" }))).toBe(false);
    expect(canPick(undefined)).toBe(false);
  });
  it("a folder field gets a hint only on a limited connection", () => {
    expect(limitedFolderHint(drive({ limited: true }), "Google Drive")).toMatch(/only the folders that it made in Google Drive/);
    expect(limitedFolderHint(drive(), "Google Drive")).toBeUndefined();
    expect(limitedFolderHint(undefined, "Google Drive")).toBeUndefined();
  });
  it("the picker's values are app fields: a connection on the platform's app does not show them", () => {
    const p = { credential_fields: [{ key: "client_id" }, { key: "client_secret" }, { key: "upload_folder" }, { key: "app_id", after_connect: true },
      { key: "api_key", after_connect: true }], oauth: true, server_app: true } as unknown as ProviderMeta;
    expect(settingsFields(p, drive({ platform_app: true } as Partial<Connection>)).map((f) => f.key)).toEqual(["upload_folder"]);
    expect(settingsFields(p, drive()).map((f) => f.key)).toEqual(["client_id", "client_secret", "upload_folder", "app_id", "api_key"]);
    expect(connectFields(p, true).map((f) => f.key)).toEqual(["client_id", "client_secret", "upload_folder"]);
    expect(connectFields(p, false).map((f) => f.key)).toEqual(["upload_folder"]);
  });
});

describe("the provider filters of an import (review finding B13)", () => {
  const repos = { key: "repositories", label: "Repositories", choices: "repositories", multiple: true };
  const labels = { key: "labels", label: "Labels", choices: "labels", multiple: true, context: ["repositories"] };

  it("sends only the filters of the chosen kind: a label chosen for issues is not sent for pull requests", () => {
    const chosen = { repositories: ["acme/web"], labels: ["bug"] };
    expect(chosenFilters([repos, labels], chosen)).toEqual({ repositories: ["acme/web"], labels: ["bug"] });
    expect(chosenFilters([repos], chosen)).toEqual({ repositories: ["acme/web"] });
    expect(chosenFilters([repos], { labels: ["bug"] })).toBeUndefined();
    expect(chosenFilters([repos, labels], { repositories: [] })).toBeUndefined();
  });

  it("gives the labels list the chosen repositories as its context, as many as fit in one value", () => {
    expect(filterContext(labels, {})).toEqual({});
    expect(filterContext(labels, { repositories: ["acme/web", "acme/api"] })).toEqual({ repositories: "acme/web,acme/api" });
    expect(filterContext(repos, { repositories: ["acme/web"] })).toEqual({});
    const many = Array.from({ length: 100 }, (_, i) => `acme/repository-${i}`);
    const value = filterContext(labels, { repositories: many }).repositories;
    expect(value.length).toBeLessThanOrEqual(500);
    expect(value.split(",")).toEqual(many.slice(0, value.split(",").length));
  });
});

describe("poll intervals and their cost (lib/syncForecast.ts)", () => {
  const week = (requests: number, syncs: number, failed = 0) => ({ requests, syncs, failed, limited: 0, hooks: 0 });
  const usage = (w: ReturnType<typeof week>) => ({ today: week(0, 0), week: w, days: [] });

  it("lists 10 minutes to a day, with an older value among them", () => {
    expect(POLL_CHOICES[0]).toBe(10);
    expect(pollChoices(15)).toEqual(POLL_CHOICES);
    expect(pollChoices(45)).toEqual([10, 15, 30, 45, 60, 240, 1440]);
    expect([10, 60, 240, 1440].map(pollLabel)).toEqual(["10 minutes", "hour", "4 hours", "day"]);
  });

  it("counts the polls of a day and their requests from the week's requests for each sync", () => {
    expect(forecast(15, { webhooks: "waiting", hooked_minutes: 30, usage: usage(week(300, 90, 10)) })).toEqual({ every: 15, syncs: 96, requests: 288 });
    expect(forecast(15, { webhooks: "none", hooked_minutes: 30, usage: usage(week(0, 0)) })).toEqual({ every: 15, syncs: 96, requests: null });
  });

  it("while webhooks arrive, polls come at most every hooked_minutes", () => {
    expect(forecast(10, { webhooks: "live", hooked_minutes: 30, usage: usage(week(20, 10)) })).toEqual({ every: 30, syncs: 48, requests: 96 });
    expect(forecast(60, { webhooks: "live", hooked_minutes: 30, usage: usage(week(20, 10)) }).every).toBe(60);
  });
});
