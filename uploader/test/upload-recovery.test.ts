import { randomUUID, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { editorDocument, EditorEvent } from './editor-dom-harness.js';

const settle = () => new Promise<void>(resolve => setImmediate(resolve));
function fixture(fields: Record<string, string>, firstSend?: Promise<unknown>) {
  const owner = randomUUID(); let signedIn: string = owner; let paused = false, epoch = 0;
  const dom = editorDocument('<main><p id="status"></p><button id="send">Upload</button></main>');
  const status = dom.document.getElementById('status')!, button = dom.document.getElementById('send')!;
  const sends: Record<string, unknown>[] = []; const reads: string[] = [];
  let upload: (fields: Record<string, unknown>) => Promise<unknown> = async () => { throw new Error('response lost'); };
  let receipt: (id: string) => Promise<unknown> = async () => { throw Object.assign(new Error('missing'), { status: 404 }); };
  const client = {
    uploadOne: async (_file: File, value: Record<string, unknown>) => {
      sends.push(value);
      return sends.length === 1 && firstSend ? firstSend : upload(value);
    },
    receipt: async (id: string) => { reads.push(id); return receipt(id); },
    me: async () => ({ userId: signedIn }),
  };
  const context: Record<string, unknown> = { document: dom.document, crypto: webcrypto,
    addEventListener: dom.document.addEventListener, setTimeout, clearTimeout,
    localStorage: { setItem() { throw new Error('Files must not be persisted'); } } };
  context.window = context; vm.createContext(context);
  vm.runInContext(readFileSync('public/media-api.js', 'utf8'), context);
  (context.MediaApi as { makeClient: () => typeof client }).makeClient = () => client;
  vm.runInContext(readFileSync('public/upload-recovery.js', 'utf8'), context);
  const recovery = {
    ownerEpoch: () => epoch,
    canAdopt: (id: string) => id === owner && !paused,
    observeOwner: (id: string | null) => { if (id !== owner) { paused = true; epoch++; } },
    resumeOwner: (id: string, expected: number) => {
      if (expected !== epoch || id !== owner) return false;
      paused = false; return true;
    },
  };
  const result = (context.UploadRecovery as { run(options: object): Promise<unknown> }).run({
    file: new File(['photo'], 'photo.jpg'), fields, ownerId: owner, recovery, status, button,
    copy: new Proxy({}, { get: (_target, key) => String(key) }), onUnauthed() {},
  });
  const check = () => dom.created.find(element => element.tagName === 'BUTTON' && element !== button)!;
  return { owner, result, sends, reads, status, button, dom, check,
    setOwner: (id: string) => { signedIn = id; recovery.observeOwner(id); },
    resume: () => { signedIn = owner; recovery.resumeOwner(owner, epoch); },
    setUpload: (fn: typeof upload) => { upload = fn; }, setReceipt: (fn: typeof receipt) => { receipt = fn; } };
}
const image = { key: 'trips/photo-12345678', src: 'https://images.test/trips/photo-12345678', width: 8, height: 6, status: 'processing' };

describe('shared inline upload recovery', () => {
  it.each(['lost', 'accepted', 'lost after ABA', 'accepted after ABA'])('retains the manual check without an automatic probe or adoption for a stale send: %s', async outcome => {
    const send = Promise.withResolvers<unknown>();
    const f = fixture({ key: 'pages/contact/photo' }, send.promise);
    f.setOwner(randomUUID());
    if (outcome.endsWith('ABA')) f.resume();
    const uploadId = f.sends[0]!.uploadId;
    if (outcome.startsWith('lost')) send.reject(new Error('response lost'));
    else send.resolve({ ...image, state: 'accepted', ownerUserId: f.owner, uploadId });
    await settle();
    expect(f.reads).toEqual([]);
    expect(f.button.disabled).toBe(true);
    expect(f.check().hidden).toBe(false);
    expect(f.check().textContent).toBe('uploadCheckAgain');
    f.resume();
    f.setReceipt(async id => ({ state: 'accepted', ownerUserId: f.owner, uploadId: id, result: image }));
    f.check().click(); expect(await f.result).toEqual(image);
    expect(f.sends).toHaveLength(1);
    expect(f.reads).toEqual([uploadId]);
  });

  it.each(['automatic', 'manual'])('does not adopt an in-flight %s receipt across owner ABA, leaving Check again usable', async kind => {
    const receipt = Promise.withResolvers<unknown>();
    const f = fixture({ key: 'trips/story/body' });
    if (kind === 'manual') await settle();
    f.setReceipt(() => receipt.promise);
    if (kind === 'manual') f.check().click();
    await settle();
    const uploadId = f.sends[0]!.uploadId;
    expect(f.reads).toHaveLength(kind === 'manual' ? 2 : 1);
    f.setOwner(randomUUID()); f.resume();
    const accepted = { ownerUserId: f.owner, uploadId, state: 'accepted', result: image };
    receipt.resolve(accepted); await settle();
    expect(f.check().hidden).toBe(false);
    expect(f.check().textContent).toBe('uploadCheckAgain');
    expect(f.button.disabled).toBe(true);
    f.setReceipt(async () => accepted);
    f.check().click(); expect(await f.result).toEqual(image);
    expect(f.reads).toHaveLength(kind === 'manual' ? 3 : 2);
    expect(f.sends).toHaveLength(1);
  });

  it.each(['trips/story/hero', 'trips/story/body', 'trips/story/title', 'pages/about/photo'])('keeps %s unknown until an explicit read finds acceptance, without resending', async key => {
    const f = fixture({ key, alt: 'Captured alt' }); await settle();
    expect(f.sends).toHaveLength(1); expect(f.reads).toHaveLength(1);
    expect(f.sends[0]).toMatchObject({ key, alt: 'Captured alt', expectedOwnerId: f.owner, uploadId: expect.any(String), retryGeneration: 0 });
    expect(f.status.textContent).toContain('uploadUnknown'); expect(f.button.disabled).toBe(true);
    const before = new EditorEvent('beforeunload', { bubbles: true, cancelable: true }); f.button.dispatchEvent(before);
    expect(before.defaultPrevented).toBe(true);
    f.setReceipt(async id => ({ state: 'accepted', ownerUserId: f.owner, uploadId: id, result: image }));
    f.check().click(); expect(await f.result).toEqual(image);
    expect(f.sends).toHaveLength(1); expect(f.reads).toHaveLength(2); expect(f.button.disabled).toBe(false);
    const after = new EditorEvent('beforeunload', { bubbles: true, cancelable: true }); f.button.dispatchEvent(after);
    expect(after.defaultPrevented).toBe(false);
  });
  it('never sends or adopts an unresolved file as a different account', async () => {
    const f = fixture({ key: 'pages/about/photo' }); await settle();
    f.setOwner(randomUUID()); f.check().click(); await settle();
    expect(f.status.textContent).toContain('uploadOwnerChanged');
    expect(f.reads).toHaveLength(1); expect(f.sends).toHaveLength(1);
    f.setOwner(f.owner); await settle(); // sign-in/focus is not a retry or a probe
    expect(f.reads).toHaveLength(1);
    f.setReceipt(async id => ({ state: 'accepted', ownerUserId: f.owner, uploadId: id, result: image }));
    f.check().click(); expect(await f.result).toEqual(image); expect(f.sends).toHaveLength(1);
  });
  it('retransmits only after explicit confirmation of a new server retry generation', async () => {
    const f = fixture({ key: 'trips/story/hero' });
    f.setReceipt(async id => ({ state: 'retryable', ownerUserId: f.owner, uploadId: id, retryGeneration: 1 }));
    await settle(); expect(f.sends).toHaveLength(1); expect(f.check().textContent).toBe('uploadRetry');
    f.setUpload(async fields => ({ ...image, state: 'accepted', ownerUserId: f.owner, uploadId: fields.uploadId }));
    f.check().click(); expect(await f.result).toMatchObject(image);
    expect(f.sends).toHaveLength(2);
    expect(f.sends[1]).toEqual({ ...f.sends[0], retryGeneration: 1 });
  });
});
