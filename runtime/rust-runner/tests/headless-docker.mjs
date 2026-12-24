#!/usr/bin/env node
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { request } from 'node:http';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const [command, ...args] = process.argv.slice(2);
const state = process.env.OPEN_HARNESS_RUNNER_STATE_DIR;
const emit = (v) => process.stdout.write(JSON.stringify(v) + '\n');
const after = (k) => args[args.indexOf(k) + 1];
const image = 'sha256:' + (existsSync(join(state, 'rebuilt-image')) ? 'e' : 'd').repeat(64);
const previous = (name) => JSON.parse(readFileSync(join(state, name + '.json')));
const name = args.includes('--name') ? after('--name') : args.at(-1);
const modelKey = 'fixture-private-key';
const imagePins = { opencode: '1.19.6', pi: '1.6.0', openhands: '1.63.1' };
const additionalImage = /^open-harness-(opencode|pi|openhands):/;

function readonlyBindSource(containerArgs, target) {
  const suffix = `,target=${target},readonly`;
  const mount = containerArgs.find((arg) => arg.startsWith('type=bind,') && arg.endsWith(suffix));
  assert.ok(mount, `${target} must be a read-only bind mount`);
  const [source] = mount.slice('type=bind,'.length, -suffix.length).match(/^(?:source|src)=(.+)$/).slice(1);
  return source;
}

function managedOptions(cli) {
  const directory = readonlyBindSource(args, '/run/open-harness');
  assert.equal(statSync(directory).mode & 0o077, 0);
  const config = (file) => {
    const value = readFileSync(join(directory, file), 'utf8');
    assert.ok(!value.includes(modelKey));
    return JSON.parse(value);
  };
  if (cli === 'opencode') {
    assert.equal(after('--workdir'), '/workspace');
    assert.equal(after('--format'), 'json');
    const provider = config('opencode.json').provider['open-harness-model'];
    const [model] = Object.keys(provider.models);
    assert.equal(after('--model'), `open-harness-model/${model}`);
    return { baseUrl: provider.options.baseURL, model };
  }
  if (cli === 'pi') {
    assert.equal(after('--workdir'), '/workspace/shared');
    assert.equal(after('--mode'), 'json');
    assert.ok(args.includes('--no-mcp') && args.includes('--no-extensions'));
    const provider = config('models.json').providers['open-harness-model'];
    assert.equal(after('--model'), provider.models[0].id);
    return { baseUrl: provider.baseUrl, model: provider.models[0].id };
  }
  assert.equal(after('--workdir'), '/workspace');
  const { baseUrl, model, provider } = config('config.json');
  return { baseUrl, model, provider };
}

function emitAdditional(cli, prompt, keyed, result) {
  const expected = prompt === 'Truncate stream' || prompt === 'Exit failure' || prompt === 'Provider error';
  assert.ok(expected || prompt === '--answer on stdin\nSecond line with π');
  const reply = result ?? `Managed reply${keyed ? ': ' + modelKey : ''}`;
  const failure = `Provider rejected ${modelKey}`;
  if (prompt === 'Provider error') {
    if (cli === 'opencode') emit({type:'error',error:{name:'APIError',data:{message:failure}}});
    if (cli === 'pi') {
      emit({type:'message_end',message:{role:'assistant',stopReason:'error',errorMessage:failure,content:[]}});
      emit({type:'agent_settled',aborted:false});
    }
    if (cli === 'openhands') emit({type:'error',message:failure});
    return;
  }
  const completed = prompt !== 'Truncate stream';
  if (cli === 'opencode') {
    emit({type:'step_start',part:{type:'step-start'}});
    emit({type:'tool_use',part:{type:'tool',callID:'tool-1',tool:'bash',state:{status:'completed',input:{command:'pwd'},output:reply}}});
    emit({type:'step_finish',part:{type:'step-finish',reason:'tool-calls'}});
    emit({type:'step_start',part:{type:'step-start'}});
    emit({type:'text',part:{type:'text',text:reply}});
    if (completed) emit({type:'step_finish',part:{type:'step-finish',reason:'stop'}});
  } else if (cli === 'pi') {
    emit({type:'tool_execution_start',toolCallId:'tool-1',toolName:'bash',args:{command:'pwd'}});
    emit({type:'tool_execution_end',toolCallId:'tool-1',toolName:'bash',result:{content:[{type:'text',text:reply}]},isError:false});
    // A key split across two text blocks still needs redaction in the assembled reply.
    const parts = keyed ? [reply.slice(0, -4), reply.slice(-4)] : [reply];
    const message = {role:'assistant',stopReason:'stop',content:parts.map(text=>({type:'text',text}))};
    emit({type:'message_end',message});
    emit({type:'agent_end',messages:[message],willRetry:false});
    if (completed) emit({type:'agent_settled',aborted:false});
  } else {
    emit({type:'tool.start',id:'tool-1',name:'terminal',preview:'pwd'});
    emit({type:'tool.complete',id:'tool-1',name:'terminal',result:reply,error:false});
    emit({type:'message',text:reply});
    if (completed) emit({type:'result',text:reply});
  }
  if (prompt === 'Exit failure') process.exitCode = 17;
}

// Track Docker identities separately from names so replacement cannot pass a reuse assertion.
function readyContainer(ref) {
  const path = join(state, ref + '.ready.json');
  return existsSync(path) ? JSON.parse(readFileSync(path)) : undefined;
}
function saveReady(container) {
  const record = JSON.stringify(container);
  writeFileSync(join(state, container.id + '.ready.json'), record);
  writeFileSync(join(state, container.name + '.ready.json'), record);
}
function recordExecution(container, prompt, env) {
  assert.ok(container.running && !container.removed, 'jobs require a running container');
  assert.ok(!env.includes('fixture-other-key'));
  const keys = ['fixture-private-key', 'fixture-rotated-key'].filter(key => env.includes(key));
  assert.equal(keys.length, 1, 'each exec gets only the selected credential');
  appendFileSync(join(state, 'ready-execs'), JSON.stringify({
    id: container.id, agent: container.agent, prompt, rotated: keys[0] === 'fixture-rotated-key',
  }) + '\n');
}
function assertClean(container) {
  const inputs = container.args.filter(arg => arg.startsWith('type=bind,') &&
    (arg.includes(',target=/home/hermes/.hermes/') || arg.endsWith(',target=/run/open-harness,readonly')));
  for (const mount of inputs) {
    const source = mount.match(/^type=bind,source=(.+?),target=/)[1];
    if (source.endsWith('/managed')) continue; // Persistent Hermes tool policy and relay directory.
    if (statSync(source).isDirectory()) assert.deepEqual(readdirSync(source), []);
    else assert.equal(statSync(source).size, 0, 'idle Hermes credentials and instructions must be empty');
  }
}

switch (command) {
  case 'info': console.log('28.0.0'); break;
  case 'image': {
    const tag = args.at(-1);
    if (after('--format') === '{{if .Config.Volumes}}declared{{else}}none{{end}}') {
      assert.match(tag, /^sha256:[a-f0-9]{64}$/);
      console.log(existsSync(join(state, 'declared-volume')) ? 'declared' : 'none');
      break;
    }
    const harness = tag.match(additionalImage)?.[1];
    if (harness && !existsSync(join(state, `${harness}.image`))) process.exit(1);
    if (harness) assert.equal(readFileSync(join(state, `${harness}.image`), 'utf8'), tag);
    console.log(tag.includes('hermes') ? image + ' 3' : image);
    break;
  }
  case 'build': {
    const tag = after('--tag');
    const harness = tag.match(additionalImage)?.[1];
    assert.ok(harness, 'build a recognized named image');
    const version = imagePins[harness];
    assert.ok(tag.startsWith(`open-harness-${harness}:${version}`));
    assert.ok(readFileSync(after('--file'), 'utf8').includes(version));
    const attempts = join(state, `${harness}.builds`);
    const first = !existsSync(attempts);
    appendFileSync(attempts, 'build\n');
    if (harness === 'pi' && first) process.exit(1);
    writeFileSync(join(state, `${harness}.image`), tag);
    break;
  }
  case 'ps': {
    const filter=after('--filter');
    if (filter?.startsWith('id=')) {
      const cached = readyContainer(filter.slice(3));
      if (cached && !cached.removed) console.log(cached.id);
      break;
    }
    const container=filter?.match(/^name=\^\/(open-harness-rust-[a-f0-9-]+)\$$/)?.[1];
    if(container && existsSync(join(state,container+'.removal-retry')))console.log('d'.repeat(64));
    break;
  }
  case 'create':
  case 'run': {
    assert.ok(!args.some((arg) => ['-t','--tty','-it','--privileged'].includes(arg)));
    assert.equal(after('--label'), 'dev.openharness.rust-runner=machine-test');
    assert.equal(after('--cap-drop'), 'ALL');
    assert.equal(after('--security-opt'), 'no-new-privileges');
    assert.ok(!args.some((arg) => arg.includes('DISPLAY') || arg.includes('docker.sock')));
    assert.ok(args.includes(image));
    if (command === 'run' && args.includes('--read-only')) {
      assert.equal(after('--entrypoint'), '/bin/sleep');
      assert.ok(args.includes('--detach') && !args.includes('--env-file'));
      assert.ok(!args.some(arg => arg.includes('fixture-private-key') || arg.includes('fixture-rotated-key')));
      assert.ok(!args.some(arg => arg.includes('/run/open-harness-prompt')));
      const agent = args.find(arg => arg.endsWith(',target=/workspace/private')).match(/\/agents\/([^/]+)\/private,/)[1];
      const agentMounts = args.filter(arg => arg.startsWith('type=bind,') && arg.includes('/agents/'));
      assert.ok(agentMounts.every(mount => mount.includes('/agents/' + agent + '/')));
      const id = randomBytes(32).toString('hex');
      saveReady({ id, name, args, agent, running: true, removed: false, resets: 0 });
      console.log(id);
      break;
    }
    const cli = args.slice(args.indexOf(image) + 1).map((arg) => ({
      codex:'codex',claude:'claude-code',opencode:'opencode',pi:'pi','/opt/open-harness/openhands.py':'openhands',
    })[arg]).find(Boolean) || 'hermes';
    if (cli === 'openhands') {
      assert.deepEqual(args.slice(args.indexOf('python3')), ['python3', '-P', '/opt/open-harness/openhands.py']);
    }
    let managed;
    if (cli !== 'hermes') {
      assert.ok(!args.includes('-i') && !args.includes('--interactive'));
      assert.equal(after('--entrypoint'), '/bin/sh');
      assert.ok(args.includes('exec "$@" < /run/open-harness-prompt'));
      const env = after('--env-file');
      assert.equal(statSync(env).mode & 0o777, 0o600);
      const vars = readFileSync(env, 'utf8').trim().split('\n');
      assert.ok(!vars.some((variable) => variable.includes('fixture-other-key')));
      assert.ok(!args.some((arg) => arg.includes(modelKey)));
      if (Object.hasOwn(imagePins, cli)) {
        const modelVar = vars.find((variable) => variable.startsWith('OPEN_HARNESS_MODEL_API_KEY='));
        assert.ok(!modelVar || modelVar === `OPEN_HARNESS_MODEL_API_KEY=${modelKey}`);
        assert.equal(vars.filter((variable) => variable.includes(modelKey)).length, Number(Boolean(modelVar)));
        assert.ok(args.some((arg, index) => args[index - 1] === '--tmpfs' && /^\/home\/agent(?::|$)/.test(arg)));
        assert.ok(!args.some((arg) => arg.includes('target=/home/agent')));
        managed = { ...managedOptions(cli), keyed: Boolean(modelVar) };
      } else {
        assert.ok(args.includes(cli === 'codex' ? '--json' : '--print'));
        assert.ok(vars.some((variable) => variable.includes(modelKey)));
      }
    }
    writeFileSync(join(state, name + '.json'), JSON.stringify({cli, args, managed}));
    break;
  }
  case 'inspect': {
    const container = readyContainer(name);
    if (!container || container.removed) process.exit(1);
    console.log(container.id + ' ' + container.running);
    break;
  }
  case 'stop': {
    const container = readyContainer(name);
    assert.ok(container.running && !container.removed);
    if (existsSync(join(state, container.id + '.fail-stop'))) process.exit(1);
    container.running = false;
    saveReady(container);
    break;
  }
  case 'rm': {
    const container = readyContainer(name);
    if (container) {
      if (existsSync(join(state, container.id + '.fail-remove'))) process.exit(1);
      container.running = false;
      container.removed = true;
      saveReady(container);
      break;
    }
    const retry=join(state,name+'.removal-retry');
    if(existsSync(join(state,name+'.json')) && previous(name).cli==='codex' && !existsSync(retry)) {
      writeFileSync(retry,'once');process.exit(1);
    }
    appendFileSync(join(state, 'removed'), name + '\n'); break;
  }
  case 'exec': {
    assert.ok(!args.includes('-t'));
    if (args.includes('--env-file')) {
      const i = args.indexOf('--env-file');
      const container = readyContainer(args[i+2]);
      const env = readFileSync(args[i+1], 'utf8');
      assert.ok(args.includes('exec "$@" < /run/open-harness/prompt'));
      assert.ok(!args.includes('-i'));
      const inputs = readonlyBindSource(container.args, '/run/open-harness');
      const prompt = readFileSync(join(inputs, 'prompt'), 'utf8');
      recordExecution(container, prompt, env);
      if (prompt === 'Slow job') {
        writeFileSync(join(state, container.id + '.started'), 'started');
        await delay(30_000);
        break;
      }
      const cli = args.slice(i+3).find(arg => ['codex', 'claude', 'opencode', 'pi', '/opt/open-harness/openhands.py'].includes(arg));
      if (cli === 'codex') {
        emit({type:'item.completed',item:{type:'agent_message',text:prompt}});
        emit({type:'turn.completed'});
      } else if (cli === 'claude') {
        emit({type:'assistant',message:{content:[{type:'text',text:prompt}]}});
        emit({type:'result',subtype:'success',result:prompt});
      } else {
        assert.ok(cli);
        emitAdditional(cli === '/opt/open-harness/openhands.py' ? 'openhands' : cli,
          '--answer on stdin\nSecond line with π', false, prompt);
      }
      break;
    }
    assert.ok(args.includes('-i'));
    const name = args[args.indexOf('python') - 1];
    const container = readyContainer(name);
    const agent = container?.agent ?? 'agent0';
    const managed = join(state, 'agents', agent, 'managed');
    const configPath = container ? readonlyBindSource(container.args, '/home/hermes/.hermes/config.yaml')
      : join(state, 'agents', agent, 'profile', 'config.yaml');
    const sessionEnv = JSON.parse(readFileSync(configPath)).mcp_servers.open_harness.env;
    const post=(path,token) => new Promise((resolve,reject)=>{
      const options={socketPath:join(managed,'coord.sock'),method:'POST',path,headers:{
        authorization:'Bearer '+token,'x-open-harness-agent':agent,'x-open-harness-run':sessionEnv.OPEN_HARNESS_RUN_ID,'content-type':'application/json'}};
      const r=request(options,res=>{res.resume();res.on('end',()=>resolve(res.statusCode));});
      r.on('error',reject);r.end('{}');
    });
    assert.equal(await post('/v1/bootstrap',sessionEnv.OPEN_HARNESS_AGENT_TOKEN),404);
    assert.equal(await post('/internal/task','wrong-token'),403);
    if (!container) assert.equal(await post('/internal/task',sessionEnv.OPEN_HARNESS_AGENT_TOKEN),200);
    const session = 'hermes-test-session';
    const event=(type,payload)=>emit({method:'event',params:{type,session_id:session,payload}});
    event('gateway.ready',{});
    for await (const line of createInterface({input:process.stdin})) {
      const rpc=JSON.parse(line);
      if (rpc.method==='session.create') emit({id:rpc.id,result:{session_id:session}});
      if (rpc.method==='prompt.submit') {
        if (container) recordExecution(container, rpc.params.text,
          readFileSync(readonlyBindSource(container.args, '/home/hermes/.hermes/.env'), 'utf8'));
        else assert.equal(rpc.params.text,'Answer via stdin only');
        const text = container ? rpc.params.text : 'Hermes reply';
        event('message.delta',{text});
        event('message.complete',{text,status:'complete'});
      }
    }
    break;
  }
  case 'start': {
    const container = readyContainer(name);
    if (container) {
      assert.ok(!container.running && !container.removed);
      assertClean(container);
      container.running = true;
      container.resets++;
      saveReady(container);
      break;
    }
    assert.ok(args.includes('--attach') && !args.includes('-i') && !args.includes('-t'));
    const config = previous(name);
    assert.equal(existsSync(config.args[config.args.indexOf('--env-file') + 1]), false);
    const promptPath = readonlyBindSource(config.args, '/run/open-harness-prompt');
    assert.equal(statSync(promptPath).mode & 0o777, 0o600);
    const prompt = readFileSync(promptPath, 'utf8');
    assert.ok(!config.args.some((arg) => arg.includes(prompt)), 'the prompt must stay out of Docker argv');
    if (prompt === 'Slow job') {
      writeFileSync(join(state, `${name}.started`), 'started');
      await delay(30_000);
      break;
    }
    if (config.managed) {
      emitAdditional(config.cli, prompt, config.managed.keyed);
      break;
    }
    if (prompt === 'Truncate stream') break;
    assert.equal(prompt,'Answer via stdin only');
    if(config.cli==='claude-code'){
      emit({type:'assistant',message:{content:[{type:'text',text:'Claude reply: fixture-private-key'}]}});
      emit({type:'result',subtype:'success',result:'Claude reply: fixture-private-key'});
    }else{
      emit({type:'item.completed',item:{type:'agent_message',text:'Codex reply: fixture-private-key'}});
      emit({type:'turn.completed'});
    }
    break;
  }
  default: process.exit(1);
}
