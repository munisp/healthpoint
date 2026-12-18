/**
 * driver-storage-state.test.ts — wave p30 (R-4): parked browser-session
 * persistence. The driver must capture the page storage state at checkpoint
 * park, persist it ENCRYPTED (AES-256-GCM envelope, never plaintext), pin it
 * with a sha256 integrity hash, and restore it into the resume page — while
 * failing closed on tampered or legacy-plaintext state.
 *
 * EXECUTED against the local TEST HARNESS (test-harness/fake-portal.ts);
 * asserts nothing about the real portal.
 */
import { describe, it, expect } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// credential-crypto requires this key. Test-fixture key — same value as
// server/journeys/env-defaults.ts; never used outside tests.
process.env.EMR_CREDENTIALS_ENCRYPTION_KEY ??=
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

import { defaultPortalMap } from "./config";
import {
  PortalRpaDriver,
  InMemoryRunStore,
  createFilesystemEvidenceSink,
  type DriverDeps,
  type ResumePageOptions,
  type RunInput,
} from "./driver";
import { createFakePortalPage, FAKE_PORTAL_FIELDS, type FakePortalOptions } from "./test-harness/fake-portal";
import { encryptToken } from "../../credential-crypto";

const CREDS = { email: "rpa@acme.example", password: "super-secret-password-123" };
const MFA_URL = "https://secure.login.gov/login/two_factor/authenticator";

function makeDeps(fakeOpts: FakePortalOptions = {}, env: Record<string, string | undefined> = {}) {
  const store = new InMemoryRunStore();
  let factoryCalls = 0;
  let fake = createFakePortalPage(fakeOpts);
  const seenFactoryOpts: Array<ResumePageOptions | undefined> = [];
  const deps: DriverDeps = {
    portalMap: defaultPortalMap,
    credentialResolver: { resolve: async () => CREDS },
    evidenceSink: createFilesystemEvidenceSink(mkdtempSync(join(tmpdir(), "rpa-ss-"))),
    runStore: store,
    env,
    pageFactory: async (opts) => {
      seenFactoryOpts.push(opts);
      factoryCalls++;
      fake = createFakePortalPage(fakeOpts);
      if (fakeOpts.mfa && factoryCalls > 1) {
        await fake.page.goto(MFA_URL);
      }
      return fake;
    },
  };
  return { deps, store, seenFactoryOpts };
}

const input: RunInput = {
  submissionId: "sub-ss-1",
  portalFields: { ...FAKE_PORTAL_FIELDS },
  credentialsRef: "TEST_CRED_REF",
  mode: "DRY_RUN",
  actorId: "user-1",
};

describe("portal-rpa driver — parked storage state (R-4)", () => {
  it("park persists the session ENCRYPTED with an integrity hash; the public result strips it", async () => {
    const { deps, store } = makeDeps({ mfa: true });
    const first = await new PortalRpaDriver(deps).runPortalSubmission(input);
    expect(first.status).toBe("CHECKPOINT_REQUIRED");

    const record = await store.get(first.runId);
    expect(record).toBeDefined();
    // Envelope form v1t.<iv>.<tag>.<ciphertext> — never the plaintext JSON.
    expect(record!.parkedStorageState).toMatch(/^v1t\./);
    expect(record!.parkedStorageState).not.toContain('"fake":true');
    expect(record!.parkedStorageStateHash).toMatch(/^[a-f0-9]{64}$/);
    expect(record!.parkedUrl).toBe(MFA_URL);
    // The public result carries none of the parked-session internals.
    const pub = JSON.stringify(first);
    expect(pub).not.toContain("parkedStorageState");
    expect(pub).not.toContain("parkedUrl");
    expect(pub).not.toContain('"fake":true');
  });

  it("resume restores the decrypted session into the new page (factory receives state + parked URL)", async () => {
    const { deps, seenFactoryOpts } = makeDeps({ mfa: true });
    const driver = new PortalRpaDriver(deps);
    const first = await driver.runPortalSubmission(input);
    expect(first.checkpoint?.kind).toBe("MFA");

    const resumed = await driver.resumeRun(first.resumeToken!, input, { mfaCode: "000000" });
    expect(resumed.status).toBe("DRY_RUN_COMPLETE");

    // Call 1 is the initial run (no opts); call 2 is the resume.
    expect(seenFactoryOpts.length).toBe(2);
    const resumeOpts = seenFactoryOpts[1];
    expect(resumeOpts).toBeDefined();
    expect(resumeOpts!.storageState).toBe(JSON.stringify({ fake: true, url: MFA_URL }));
    expect(resumeOpts!.resumeUrl).toBe(MFA_URL);
  });

  it("tampered stored session state fails closed (hash mismatch)", async () => {
    const { deps, store } = makeDeps({ mfa: true });
    const driver = new PortalRpaDriver(deps);
    const first = await driver.runPortalSubmission(input);

    // Simulate a payload edit: a VALID envelope over different content,
    // leaving the recorded integrity hash untouched.
    const record = (await store.get(first.runId))!;
    record.parkedStorageState = encryptToken(JSON.stringify({ fake: "tampered" }));

    await expect(driver.resumeRun(first.resumeToken!, input, { mfaCode: "000000" }))
      .rejects.toThrow(/integrity verification/);
  });

  it("legacy plaintext stored state fails closed (never resumed from)", async () => {
    const { deps, store } = makeDeps({ mfa: true });
    const driver = new PortalRpaDriver(deps);
    const first = await driver.runPortalSubmission(input);

    // Simulate a pre-p30 row: plaintext state, no hash.
    const record = (await store.get(first.runId))!;
    record.parkedStorageState = JSON.stringify({ fake: true, url: MFA_URL });
    record.parkedStorageStateHash = undefined;

    await expect(driver.resumeRun(first.resumeToken!, input, { mfaCode: "000000" }))
      .rejects.toThrow(/unencrypted/i);
  });

  it("a page without storageState capability parks without state and resumes fresh (unchanged behavior)", async () => {
    const store = new InMemoryRunStore();
    let calls = 0;
    const deps: DriverDeps = {
      portalMap: defaultPortalMap,
      credentialResolver: { resolve: async () => CREDS },
      runStore: store,
      env: {},
      pageFactory: async () => {
        calls++;
        const fake = createFakePortalPage({ mfa: true });
        if (calls > 1) await fake.page.goto(MFA_URL);
        // Strip the capability: no storageState on this page.
        delete fake.page.storageState;
        return fake;
      },
    };
    const driver = new PortalRpaDriver(deps);
    const first = await driver.runPortalSubmission(input);
    expect(first.status).toBe("CHECKPOINT_REQUIRED");
    const record = (await store.get(first.runId))!;
    expect(record.parkedStorageState).toBeUndefined();
    expect(record.parkedStorageStateHash).toBeUndefined();
    const resumed = await driver.resumeRun(first.resumeToken!, input, { mfaCode: "000000" });
    expect(resumed.status).toBe("DRY_RUN_COMPLETE");
  });
});
