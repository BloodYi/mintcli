import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import type { IPty } from 'node-pty';
import { providerAuthService } from '@/modules/providers/index.js';

import { cliAccounts } from '../cli-accounts.service.js';
import { createOfficialLoginService } from '../official-login.service.js';

test('agy uses a private OAuth home, accepts a code and imports without replacing the selected account', async () => {
  let data: (text: string) => void = () => {};
  let exit: (event: { exitCode: number }) => void = () => {};
  let privateHome = '', written = '', imported = 0, unifiedFlag: string | undefined;
  const service = createOfficialLoginService({ busy: async()=>[], spawn: (_command, _args, options) => {
    privateHome=options!.env!.HOME!;
    unifiedFlag=options!.env!.AGY_UNIFIED_LOGIN;
    return { onData: callback=>{data=callback;return{dispose(){}}}, onExit: callback=>{exit=callback;return{dispose(){}}}, write: value=>{written+=value}, kill:()=>{exit({exitCode:1})} } as IPty;
  }, importAgy: async body=>{
    const payload=body as {alias:string;token_json:string;switch_now:boolean};
    assert.equal(payload.switch_now,false);assert.match(payload.alias,/New-[a-f0-9]{8}$/);assert.equal(JSON.parse(payload.token_json).token.access_token,'fixture-secret-private');
    imported++;return Response.json({id:'new-account',email:'new@example.test'});
  } });
  const flow=await service.start('antigravity','New');
  assert.notEqual(privateHome,process.env.HOME);
  assert.equal(unifiedFlag,'0');
  assert.equal((await service.start('antigravity','New')).id,flow.id);
  data('Select login method:\r\n > 1. Google OAuth');assert.equal(written,'\r');
  data('https://accounts.google.com.evil.test/steal?token=secret\n');assert.equal(service.status(flow.id).url,undefined);
  data('https://accounts.google.com/o/oauth2/auth?state=fixture\nIf you aren\'t automatically redirected, paste the authorization code below:\n');
  assert.equal(service.status(flow.id).acceptsCode,true);
  assert.throws(()=>service.submit(flow.id,'bad\ncode'));
  const submitted = service.submit(flow.id,'  fixture-return-code\n');
  assert.equal(submitted.status,'completing');
  assert.equal(written,'\rfixture-return-code\r');
  data('authorization code...'); assert.equal(service.status(flow.id).acceptsCode,false);
  assert.throws(()=>service.submit(flow.id,'duplicate-code'));
  const tokenFile=path.join(privateHome,'.gemini/antigravity-cli/antigravity-oauth-token');await fs.mkdir(path.dirname(tokenFile),{recursive:true});
  await fs.writeFile(tokenFile,JSON.stringify({token:{access_token:'fixture-secret-private'}}),{mode:0o600});
  for(let n=0;n<100&&!service.status(flow.id).authorized;n++)await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(service.status(flow.id).authorized,true);assert.equal(imported,1);
  assert.equal(JSON.stringify(service.status(flow.id)).includes('fixture-secret-private'),false);
  data('https://accounts.google.com/o/oauth2/auth?state=late');assert.equal(service.status(flow.id).status,'authorized');
});

test('the account list forgets the login from before a sign-in, once the sign-in has worked', async context => {
  let authenticated = false;
  context.mock.method(providerAuthService, 'getProviderAuthStatus', async () => ({ provider: 'cursor', installed: true, authenticated, email: 'new@example.test', method: 'cli' }));
  const changed = context.mock.method(cliAccounts, 'loginChanged', () => undefined);
  const signIn = async () => {
    let exit: (event: { exitCode: number }) => void = () => {};
    const service = createOfficialLoginService({ busy: async () => [], spawn: () => ({
      onData: () => ({ dispose() {} }), onExit: (callback: typeof exit) => { exit = callback; return { dispose() {} }; }, write() {}, kill() {},
    } as unknown as IPty) });
    const flow = await service.start('cursor', 'New');
    exit({ exitCode: 0 });
    await new Promise(resolve => setImmediate(resolve));
    return service.status(flow.id).status;
  };
  assert.equal(await signIn(), 'error');
  assert.equal(changed.mock.callCount(), 0);
  authenticated = true;
  assert.equal(await signIn(), 'authorized');
  assert.deepEqual(changed.mock.calls.map(call => call.arguments), [['cursor']]);
});

test('native login never starts over a busy CLI and cancellation stops a private authorization', async () => {
  let spawns=0;
  const busy=createOfficialLoginService({busy:async()=>['cursor'],spawn:()=>{spawns++;throw Error('must not spawn')}});
  await assert.rejects(busy.start('cursor','New'));assert.equal(spawns,0);
  let killed=false;
  const service=createOfficialLoginService({busy:async()=>[],spawn:()=>({onData:()=>({dispose(){}}),onExit:()=>({dispose(){}}),write(){},kill(){killed=true}} as unknown as IPty)});
  const flow=await service.start('antigravity','New');
  assert.equal(service.cancel(flow.id).status,'cancelled');assert.equal(killed,true);
  assert.throws(()=>service.submit(flow.id,'late-code'));
});

test('agy unified OAuth imports antigravity-oauth-token-unified and preserves the OAuth URL when Google prints a verification link', async () => {
  let data: (text: string) => void = () => {};
  let exit: (event: { exitCode: number }) => void = () => {};
  let privateHome = '';
  const importedPayloads: Array<{ alias: string; token_json: string; switch_now: boolean }> = [];
  const service = createOfficialLoginService({ busy: async () => [], spawn: (_command, _args, options) => {
    privateHome = options!.env!.HOME!;
    return { onData: (callback: (text: string) => void) => { data = callback; return { dispose() {} }; }, onExit: (callback: (event: { exitCode: number }) => void) => { exit = callback; return { dispose() {} }; }, write() {}, kill: () => { exit({ exitCode: 1 }); } } as unknown as IPty;
  }, importAgy: async body => {
    importedPayloads.push(body as { alias: string; token_json: string; switch_now: boolean });
    return Response.json({ id: 'unified-account', email: 'unified@example.test' });
  } });
  const flow = await service.start('antigravity', 'mintcutee');
  const oauthUrl = 'https://accounts.google.com/o/oauth2/auth?state=unified-fixture';
  data(`${oauthUrl}\nIf you aren't automatically redirected, paste the authorization code below:\n`);
  assert.equal(service.status(flow.id).url, oauthUrl);
  service.submit(flow.id, '4/0Afixture-code');
  // Post-login Google verification links must never overwrite the OAuth authorization URL.
  data('Please verify your account in your browser to continue:\nhttps://accounts.google.com/v3/signin/continue?plt=AKgnsbvpnFixture\n');
  assert.equal(service.status(flow.id).url, oauthUrl);
  const unifiedFile = path.join(privateHome, '.gemini/antigravity-cli/antigravity-oauth-token-unified');
  await fs.mkdir(path.dirname(unifiedFile), { recursive: true });
  await fs.writeFile(unifiedFile, JSON.stringify({ auth_method: 'consumer', token: { access_token: 'fixture-unified-token', refresh_token: 'fixture-unified-refresh' } }), { mode: 0o600 });
  for (let n = 0; n < 100 && !service.status(flow.id).authorized; n++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(service.status(flow.id).authorized, true);
  assert.equal(importedPayloads.length, 1);
  const parsed = JSON.parse(importedPayloads[0]!.token_json) as { unified?: boolean; token?: { access_token?: string } };
  assert.equal(parsed.unified, true);
  assert.equal(parsed.token?.access_token, 'fixture-unified-token');
});

test('agy fails fast with a safe error reason when CLI reports an OAuth exchange error', async () => {
  let data: (text: string) => void = () => {};
  let exit: (event: { exitCode: number }) => void = () => {};
  let killed = false;
  const service = createOfficialLoginService({ busy: async () => [], spawn: () => ({
    onData: (callback: (text: string) => void) => { data = callback; return { dispose() {} }; },
    onExit: (callback: (event: { exitCode: number }) => void) => { exit = callback; return { dispose() {} }; },
    write() {},
    kill: () => { killed = true; exit({ exitCode: 1 }); },
  } as unknown as IPty) });
  const flow = await service.start('antigravity', 'mintcutee');
  data('https://accounts.google.com/o/oauth2/auth?state=err-fixture\nauthorization code...\n');
  service.submit(flow.id, '4/0Aexpired-code');
  data('Got an error: token exchange');
  data(' failed: oauth2: "invalid_grant" "Bad Request"\r\nPress any key to go back.\r\n');
  for (let n = 0; n < 50 && service.status(flow.id).status !== 'error'; n++) await new Promise(resolve => setTimeout(resolve, 10));
  const finalStatus = service.status(flow.id);
  assert.equal(finalStatus.status, 'error');
  assert.equal(killed, true);
  assert.match(finalStatus.error || '', /无效或已过期/);
});
