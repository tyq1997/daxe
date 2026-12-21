import test from 'node:test';
import assert from 'node:assert/strict';
import {
  REMOTE_ANTIGRAVITY_LOGIN_COMMAND,
  remoteAntigravityCommand,
  remoteAntigravityPrompt,
  remoteCodexCommand,
  remoteCodexLoginCommand,
  remoteCodexPrompt,
  remotePrompt,
  remoteTraeCommand,
  remoteTraeLoginCommand,
  remoteTraePrompt,
  remoteWorkBuddyCommand,
  remoteWorkBuddyLoginCommand,
  remoteWorkBuddyPrompt,
} from '../src/features/agents/remote-bootstrap.ts';

const relay = { key: 'a'.repeat(43), mcpKey: 'b'.repeat(43), cloud: 'https://www.daxe.online', channel: 'c'.repeat(64) };
const agent = { id: 'test-agent', name: '远程 DSH' };
const hash = 'd'.repeat(64);

test('接入提示词只保留可信局域网和 HTTPS 中继，下载不发送密钥，MCP 固定回环', () => {
  const text = remotePrompt(agent, relay, ['http://198.18.0.1:5181', 'http://203.0.113.1:5181', 'http://192.168.1.9:5181'], hash);
  assert.ok(!text.includes('198.18.') && !text.includes('203.0.113.'));
  assert.ok(text.indexOf('192.168.') < text.indexOf('https://www.daxe.online'));
  const [bootstrap, config] = text.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
  assert.deepEqual(bootstrap, { channel: relay.channel, packet: 'bridge' });
  assert.equal(config.agentId, agent.id);
  assert.equal(config.autoDecisions, false);
  assert.ok(text.includes('http://127.0.0.1:' + config.mcpPort + '/mcp'));
  assert.ok(text.includes(hash));
  assert.equal(text.split(relay.key).length, 2);
});

test('无局域网仍可走云端，拒绝公网 HTTP 以及错误校验值', () => {
  assert.match(remotePrompt(agent, relay, [], hash), /https:\/\/www.daxe.online\/api\/agent-worker\/relay\/exchange/);
  assert.throws(() => remotePrompt(agent, { ...relay, cloud: 'http://203.0.113.5' }, [], hash));
  assert.throws(() => remotePrompt(agent, relay, [], 'missing'));
});

const workBuddyAgent = { id: 'wb-agent', name: '远程 WorkBuddy' };
const mixedOrigins = ['http://198.18.0.1:5181', 'http://192.168.1.9:5181', 'http://203.0.113.1:5181'];

test('WorkBuddy 提示词：Relay v4 下载 packet、SHA-256、配置权限与后台守护', () => {
  const text = remoteWorkBuddyPrompt(workBuddyAgent, relay, mixedOrigins, hash);
  assert.ok(!text.includes('198.18.') && !text.includes('203.0.113.'));
  assert.ok(text.indexOf('http://192.168.1.9:5181/api/agent-worker/relay/direct') <
    text.indexOf('https://www.daxe.online/api/agent-worker/relay/exchange'));
  assert.match(text, /AES-256-GCM/);
  assert.match(text, /bridge-workbuddy/);
  const jsonLines = text.split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line));
  assert.deepEqual(jsonLines[0], { channel: relay.channel, packet: 'bridge-workbuddy' });
  const config = jsonLines[1];
  assert.equal(config.agentId, workBuddyAgent.id);
  assert.equal(config.name, workBuddyAgent.name);
  assert.equal(config.key, relay.key);
  assert.equal(config.mcpKey, relay.mcpKey);
  assert.equal(config.cloud, 'https://www.daxe.online');
  assert.deepEqual(config.lan, ['http://192.168.1.9:5181']);
  assert.equal(config.autoDecisions, false);
  assert.equal(config.mcpPort, 32000 + (parseInt(relay.channel.slice(0, 4), 16) % 20000));
  assert.ok(text.includes(hash));
  assert.match(text, /workbuddy-remote-bridge\.mjs/);
  assert.match(text, /workbuddy-remote\.json/);
  assert.match(text, /icacls/);
  assert.match(text, /chmod 600/);
  assert.match(text, /Node\.js >= 22/);
  assert.match(text, /心跳/);
  assert.match(text, /守护/);
  assert.match(text, /start-bridge\.vbs/);
  assert.match(text, /wscript\.exe/);
  assert.match(text, /SW_HIDE/);
  assert.match(text, /MainWindowHandle/);
  assert.ok(text.indexOf('192.168.1.9') < text.indexOf('https://www.daxe.online'));
  assert.equal(text.split(relay.key).length, 2, '主密钥只能在配置 JSON 出现一次');
  assert.equal(text.split(relay.mcpKey).length, 2, 'MCP 密钥只能在配置 JSON 出现一次');
  assert.ok(!jsonLines[0] || !JSON.stringify(jsonLines[0]).includes(relay.key));
  assert.ok(!text.includes('Authorization'));
});

test('WorkBuddy 提示词拒绝无效地址与校验值，允许仅有云端', () => {
  const text = remoteWorkBuddyPrompt(workBuddyAgent, relay, [], hash);
  assert.match(text, /https:\/\/www\.daxe\.online\/api\/agent-worker\/relay\/exchange/);
  assert.throws(() => remoteWorkBuddyPrompt(workBuddyAgent, { ...relay, cloud: 'http://203.0.113.5' }, [], hash));
  assert.throws(() => remoteWorkBuddyPrompt(workBuddyAgent, { ...relay, cloud: null }, [], hash));
  assert.throws(() => remoteWorkBuddyPrompt(workBuddyAgent, relay, [], 'missing'));
  assert.throws(() => remoteWorkBuddyPrompt(workBuddyAgent, { ...relay, key: 'short' }, [], hash));
  assert.match(remoteWorkBuddyPrompt(
    workBuddyAgent,
    { ...relay, lan: ['http://10.0.0.8:5181'] },
    [],
    hash,
  ), /http:\/\/10\.0\.0\.8:5181\/api\/agent-worker\/relay\/direct/);
});

test('WorkBuddy 一键命令：PowerShell 与 Bash 下载、校验、限权并后台启动', () => {
  const commands = remoteWorkBuddyCommand(workBuddyAgent, relay, mixedOrigins, hash);
  for (const [shell, text] of Object.entries(commands)) {
    assert.equal(typeof text, 'string');
    assert.ok(text.includes('bridge-workbuddy'), `${shell} 缺少 WorkBuddy packet`);
    assert.ok(text.includes(hash), `${shell} 缺少 SHA-256`);
    assert.ok(text.includes('workbuddy-remote-bridge.mjs'));
    assert.ok(text.includes('workbuddy-remote.json'));
    assert.ok(text.includes(relay.channel));
    assert.ok(!text.includes('198.18.') && !text.includes('203.0.113.'), `${shell} 泄漏非法地址`);
    assert.ok(!text.includes('Authorization'), `${shell} 不应带授权头`);
    assert.equal(text.split(relay.key).length, 2, `${shell} 主密钥只能出现在配置 JSON 一次`);
    assert.equal(text.split(relay.mcpKey).length, 2, `${shell} MCP 密钥只能出现在配置 JSON 一次`);
    assert.ok(text.includes('"packet":"bridge-workbuddy"'));
    assert.ok(text.includes('"autoDecisions":false'));
    assert.match(text, /心跳|heartbeat/i);
  }
  assert.match(commands.powershell, /Invoke-WebRequest/);
  assert.match(commands.powershell, /Get-FileHash -Algorithm SHA256/);
  assert.match(commands.powershell, /icacls \$config .*\(R,W\)/);
  assert.match(commands.powershell, /Get-Command node\.exe/);
  assert.match(commands.powershell, /Start-Process/);
  assert.match(commands.powershell, /Startup/);
  assert.match(commands.powershell, /DaxeWorkBuddyRemote\.vbs/);
  assert.match(commands.powershell, /start-bridge\.vbs/);
  assert.match(commands.powershell, /WScript\.Shell/);
  assert.ok(!commands.powershell.includes('start "" /min'), 'Windows 开机自启不应使用会显示任务栏窗口的 /min');
  assert.match(commands.powershell, /Start-Sleep -Seconds 25/);
  assert.match(commands.powershell, /Remove-Item .*\$bridge/);
  assert.match(commands.bash, /curl -fsS/);
  assert.match(commands.bash, /sha256sum/);
  assert.match(commands.bash, /shasum -a 256/);
  assert.match(commands.bash, /chmod 600 "\$CFG"/);
  assert.match(commands.bash, /systemctl --user enable --now daxe-workbuddy-remote\.service/);
  assert.match(commands.bash, /Restart=always/);
  assert.match(commands.bash, /nohup/);
  assert.match(commands.bash, /sleep 25/);
  assert.ok(!commands.bash.includes('echo $json'));
  assert.ok(!commands.powershell.includes('Write-Host $json'));
});

test('WorkBuddy 一键命令支持按 shell 取字符串，且兜底命令包含 --login', () => {
  const commands = remoteWorkBuddyCommand(workBuddyAgent, relay, [], hash);
  assert.equal(remoteWorkBuddyCommand(workBuddyAgent, relay, [], hash, 'bash'), commands.bash);
  assert.equal(remoteWorkBuddyCommand('powershell', workBuddyAgent, relay, [], hash), commands.powershell);
  assert.throws(() => remoteWorkBuddyCommand(workBuddyAgent, relay, [], 'missing'));
  assert.match(remoteWorkBuddyLoginCommand('bash'), /--login/);
  assert.match(remoteWorkBuddyLoginCommand('bash'), /\$HOME\/\.daxe\/workbuddy-remote\/workbuddy-remote-bridge\.mjs/);
  assert.match(remoteWorkBuddyLoginCommand('powershell'), /--login/);
  assert.match(remoteWorkBuddyLoginCommand('powershell'), /USERPROFILE/);
});

const codexAgent = { id: 'codex-agent', name: '远程 Codex' };
const antigravityAgent = { id: 'agy-agent', name: '远程 Antigravity' };

test('Codex 提示词：Relay v4 packet、SHA-256、codexHome 与零密钥泄露', () => {
  const codexHome = '/opt/codex-home';
  const text = remoteCodexPrompt(codexAgent, relay, mixedOrigins, hash, codexHome);
  assert.ok(!text.includes('198.18.') && !text.includes('203.0.113.'));
  assert.ok(text.indexOf('http://192.168.1.9:5181/api/agent-worker/relay/direct') <
    text.indexOf('https://www.daxe.online/api/agent-worker/relay/exchange'));
  assert.match(text, /AES-256-GCM/);
  assert.match(text, /bridge-codex/);
  const jsonLines = text.split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line));
  assert.deepEqual(jsonLines[0], { channel: relay.channel, packet: 'bridge-codex' });
  const config = jsonLines[1];
  assert.equal(config.agentId, codexAgent.id);
  assert.equal(config.name, codexAgent.name);
  assert.equal(config.codexHome, codexHome);
  assert.equal(config.mcpKey, relay.mcpKey);
  assert.equal(config.mcpPort, 32000 + (parseInt(relay.channel.slice(0, 4), 16) % 20000));
  assert.deepEqual(config.lan, ['http://192.168.1.9:5181']);
  assert.equal(config.cloud, 'https://www.daxe.online');
  assert.ok(text.includes(hash));
  assert.match(text, /codex-remote-bridge\.mjs/);
  assert.match(text, /codex-remote\.json/);
  assert.match(text, /codex login --device-auth/);
  assert.match(text, /--login/);
  assert.match(text, /icacls/);
  assert.match(text, /chmod 600/);
  assert.match(text, /Node\.js >= 22/);
  assert.match(text, /心跳/);
  assert.match(text, /守护/);
  assert.match(text, /start-bridge\.vbs/);
  assert.match(text, /wscript\.exe/);
  assert.match(text, /SW_HIDE/);
  assert.match(text, /MainWindowHandle/);
  assert.ok(!text.includes('Authorization'));
  assert.equal(text.split(relay.key).length, 2, '主密钥只能在配置 JSON 出现一次');
  assert.equal(text.split(relay.mcpKey).length, 2, 'MCP 密钥只能在配置 JSON 出现一次');
  assert.ok(!JSON.stringify(jsonLines[0]).includes(relay.key), '下载请求不能携带密钥');
  assert.equal(remoteCodexPrompt(codexAgent, relay, mixedOrigins, hash, { codexHome }), text);
  const plain = remoteCodexPrompt(codexAgent, relay, [], hash);
  assert.match(plain, /https:\/\/www\.daxe\.online\/api\/agent-worker\/relay\/exchange/);
  const plainConfig = plain.split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line))[1];
  assert.equal('codexHome' in plainConfig, false);
  assert.throws(() => remoteCodexPrompt(codexAgent, { ...relay, cloud: 'http://203.0.113.5' }, [], hash));
  assert.throws(() => remoteCodexPrompt(codexAgent, relay, [], 'missing'));
  assert.throws(() => remoteCodexPrompt(codexAgent, { ...relay, key: 'short' }, [], hash));
});

test('Codex 一键命令：PowerShell / Bash 下载、校验、codexHome、守护与零密钥泄露', () => {
  const codexHome = 'C:\\Users\\alice\\.codex-alt';
  const commands = remoteCodexCommand(codexAgent, relay, mixedOrigins, hash, codexHome);
  for (const [shell, text] of Object.entries(commands)) {
    assert.equal(typeof text, 'string');
    assert.ok(text.includes('bridge-codex'), `${shell} 缺少 Codex packet`);
    assert.ok(text.includes(hash), `${shell} 缺少 SHA-256`);
    assert.ok(text.includes('codex-remote-bridge.mjs'));
    assert.ok(text.includes('codex-remote.json'));
    assert.ok(text.includes('codexHome'));
    assert.ok(text.includes('codex-alt'));
    assert.ok(text.includes(relay.channel));
    assert.ok(!text.includes('198.18.') && !text.includes('203.0.113.'), `${shell} 泄漏非法地址`);
    assert.ok(!text.includes('Authorization'), `${shell} 不应带授权头`);
    assert.equal(text.split(relay.key).length, 2, `${shell} 主密钥只能出现在配置 JSON 一次`);
    assert.equal(text.split(relay.mcpKey).length, 2, `${shell} MCP 密钥只能出现在配置 JSON 一次`);
    assert.ok(text.includes('"packet":"bridge-codex"'));
    assert.ok(text.includes('"autoDecisions":false'));
    assert.match(text, /心跳|heartbeat/i);
  }
  assert.match(commands.powershell, /Invoke-WebRequest/);
  assert.match(commands.powershell, /Get-FileHash -Algorithm SHA256/);
  assert.match(commands.powershell, /icacls \$config .*\(R,W\)/);
  assert.match(commands.powershell, /Get-Command node\.exe/);
  assert.match(commands.powershell, /Start-Process/);
  assert.match(commands.powershell, /DaxeCodexRemote\.vbs/);
  assert.match(commands.powershell, /start-bridge\.vbs/);
  assert.ok(!commands.powershell.includes('start "" /min'));
  assert.match(commands.powershell, /Start-Sleep -Seconds 25/);
  assert.match(commands.bash, /curl -fsS/);
  assert.match(commands.bash, /sha256sum/);
  assert.match(commands.bash, /shasum -a 256/);
  assert.match(commands.bash, /chmod 600 "\$CFG"/);
  assert.match(commands.bash, /systemctl --user enable --now daxe-codex-remote\.service/);
  assert.match(commands.bash, /Restart=always/);
  assert.match(commands.bash, /nohup/);
  assert.match(commands.bash, /sleep 25/);
  assert.ok(!commands.bash.includes('echo $json'));
  assert.ok(!commands.powershell.includes('Write-Host $json'));
  const bashConfigLine = commands.bash.split('\n').find((line) => line.startsWith('{"agentId"'));
  assert.ok(bashConfigLine);
  assert.equal(JSON.parse(bashConfigLine).codexHome, codexHome);
  assert.deepEqual(remoteCodexCommand(codexAgent, relay, mixedOrigins, hash, { codexHome }), commands);
  assert.equal(remoteCodexCommand(codexAgent, relay, mixedOrigins, hash, 'powershell', codexHome), commands.powershell);
  assert.equal(remoteCodexCommand('bash', codexAgent, relay, mixedOrigins, hash, codexHome), commands.bash);
  const noHome = remoteCodexCommand(codexAgent, relay, mixedOrigins, hash);
  assert.equal(noHome.bash.includes('codexHome'), false);
  assert.throws(() => remoteCodexCommand(codexAgent, relay, [], 'bad'));
  assert.match(remoteCodexLoginCommand('bash'), /--login/);
  assert.match(remoteCodexLoginCommand('bash'), /\$HOME\/\.daxe\/codex-remote\/codex-remote-bridge\.mjs/);
  assert.match(remoteCodexLoginCommand('powershell'), /USERPROFILE/);
});

test('Antigravity 提示词与一键命令：Relay v4、SHA-256、agy login 引导与零密钥泄露', () => {
  const text = remoteAntigravityPrompt(antigravityAgent, relay, mixedOrigins, hash);
  assert.ok(!text.includes('198.18.') && !text.includes('203.0.113.'));
  assert.ok(text.indexOf('http://192.168.1.9:5181/api/agent-worker/relay/direct') <
    text.indexOf('https://www.daxe.online/api/agent-worker/relay/exchange'));
  assert.match(text, /AES-256-GCM/);
  assert.match(text, /bridge-antigravity/);
  const jsonLines = text.split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line));
  assert.deepEqual(jsonLines[0], { channel: relay.channel, packet: 'bridge-antigravity' });
  const config = jsonLines[1];
  assert.equal(config.agentId, antigravityAgent.id);
  assert.equal(config.mcpKey, relay.mcpKey);
  assert.equal(config.codexHome, undefined);
  assert.ok(text.includes(hash));
  assert.match(text, /antigravity-remote-bridge\.mjs/);
  assert.match(text, /antigravity-remote\.json/);
  assert.match(text, /agy login/);
  assert.match(text, /65 秒/);
  assert.match(text, /icacls/);
  assert.match(text, /chmod 600/);
  assert.match(text, /Node\.js >= 22/);
  assert.match(text, /心跳/);
  assert.match(text, /守护/);
  assert.match(text, /start-bridge\.vbs/);
  assert.match(text, /wscript\.exe/);
  assert.match(text, /SW_HIDE/);
  assert.match(text, /MainWindowHandle/);
  assert.ok(!text.includes('Authorization'));
  assert.equal(text.split(relay.key).length, 2, '主密钥只能在配置 JSON 出现一次');
  assert.equal(text.split(relay.mcpKey).length, 2, 'MCP 密钥只能在配置 JSON 出现一次');
  assert.ok(!JSON.stringify(jsonLines[0]).includes(relay.key), '下载请求不能携带密钥');
  assert.throws(() => remoteAntigravityPrompt(antigravityAgent, { ...relay, cloud: null }, [], hash));
  assert.throws(() => remoteAntigravityPrompt(antigravityAgent, relay, [], 'missing'));

  const commands = remoteAntigravityCommand(antigravityAgent, relay, mixedOrigins, hash);
  for (const [shell, command] of Object.entries(commands)) {
    assert.equal(typeof command, 'string');
    assert.ok(command.includes('bridge-antigravity'), `${shell} 缺少 Antigravity packet`);
    assert.ok(command.includes(hash), `${shell} 缺少 SHA-256`);
    assert.ok(command.includes('antigravity-remote-bridge.mjs'));
    assert.ok(command.includes('antigravity-remote.json'));
    assert.ok(command.includes(relay.channel));
    assert.ok(!command.includes('198.18.') && !command.includes('203.0.113.'), `${shell} 泄漏非法地址`);
    assert.ok(!command.includes('Authorization'), `${shell} 不应带授权头`);
    assert.equal(command.split(relay.key).length, 2, `${shell} 主密钥只能出现在配置 JSON 一次`);
    assert.equal(command.split(relay.mcpKey).length, 2, `${shell} MCP 密钥只能出现在配置 JSON 一次`);
    assert.ok(command.includes('"packet":"bridge-antigravity"'));
    assert.ok(command.includes('"autoDecisions":false'));
    assert.match(command, /心跳|heartbeat/i);
  }
  assert.match(commands.powershell, /Invoke-WebRequest/);
  assert.match(commands.powershell, /Get-FileHash -Algorithm SHA256/);
  assert.match(commands.powershell, /icacls \$config .*\(R,W\)/);
  assert.match(commands.powershell, /DaxeAntigravityRemote\.vbs/);
  assert.match(commands.powershell, /start-bridge\.vbs/);
  assert.ok(!commands.powershell.includes('start "" /min'));
  assert.match(commands.powershell, /Start-Sleep -Seconds 65/);
  assert.match(commands.bash, /curl -fsS/);
  assert.match(commands.bash, /sha256sum/);
  assert.match(commands.bash, /chmod 600 "\$CFG"/);
  assert.match(commands.bash, /systemctl --user enable --now daxe-antigravity-remote\.service/);
  assert.match(commands.bash, /Restart=always/);
  assert.match(commands.bash, /sleep 65/);
  assert.equal(remoteAntigravityCommand(antigravityAgent, relay, mixedOrigins, hash, 'bash'), commands.bash);
  assert.equal(remoteAntigravityCommand('powershell', antigravityAgent, relay, mixedOrigins, hash), commands.powershell);
  assert.equal(REMOTE_ANTIGRAVITY_LOGIN_COMMAND, 'agy login');
});

test('Trae 提示词与一键命令：Relay v4、SHA-256、traecli login 引导与零密钥泄露', () => {
  const traeAgent = { id: 'trae-agent', name: '远程 Trae' };
  const text = remoteTraePrompt(traeAgent, relay, mixedOrigins, hash);
  assert.ok(!text.includes('198.18.') && !text.includes('203.0.113.'));
  assert.ok(text.indexOf('http://192.168.1.9:5181/api/agent-worker/relay/direct') <
    text.indexOf('https://www.daxe.online/api/agent-worker/relay/exchange'));
  assert.match(text, /AES-256-GCM/);
  assert.match(text, /bridge-trae/);
  const jsonLines = text.split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line));
  assert.deepEqual(jsonLines[0], { channel: relay.channel, packet: 'bridge-trae' });
  const config = jsonLines[1];
  assert.equal(config.agentId, traeAgent.id);
  assert.equal(config.mcpKey, relay.mcpKey);
  assert.equal(config.codexHome, undefined);
  assert.ok(text.includes(hash));
  assert.match(text, /trae-remote-bridge\.mjs/);
  assert.match(text, /trae-remote\.json/);
  assert.match(text, /TRAE CLI 2\.0/);
  assert.match(text, /traecli acp serve/);
  assert.match(text, /traecli login/);
  assert.match(text, /TRAE IDE 的登录与 traecli 不共享/);
  assert.match(text, /45 秒/);
  assert.match(text, /icacls/);
  assert.match(text, /chmod 600/);
  assert.match(text, /Node\.js >= 22/);
  assert.match(text, /心跳/);
  assert.match(text, /守护/);
  assert.match(text, /start-bridge\.vbs/);
  assert.match(text, /wscript\.exe/);
  assert.match(text, /SW_HIDE/);
  assert.match(text, /MainWindowHandle/);
  assert.ok(!text.includes('Authorization'));
  assert.equal(text.split(relay.key).length, 2, '主密钥只能在配置 JSON 出现一次');
  assert.equal(text.split(relay.mcpKey).length, 2, 'MCP 密钥只能在配置 JSON 出现一次');
  assert.ok(!JSON.stringify(jsonLines[0]).includes(relay.key), '下载请求不能携带密钥');
  assert.throws(() => remoteTraePrompt(traeAgent, { ...relay, cloud: null }, [], hash));
  assert.throws(() => remoteTraePrompt(traeAgent, relay, [], 'missing'));

  const commands = remoteTraeCommand(traeAgent, relay, mixedOrigins, hash);
  for (const [shell, command] of Object.entries(commands)) {
    assert.equal(typeof command, 'string');
    assert.ok(command.includes('bridge-trae'), `${shell} 缺少 Trae packet`);
    assert.ok(command.includes(hash), `${shell} 缺少 SHA-256`);
    assert.ok(command.includes('trae-remote-bridge.mjs'));
    assert.ok(command.includes('trae-remote.json'));
    assert.ok(command.includes(relay.channel));
    assert.ok(!command.includes('198.18.') && !command.includes('203.0.113.'), `${shell} 泄漏非法地址`);
    assert.ok(!command.includes('Authorization'), `${shell} 不应带授权头`);
    assert.equal(command.split(relay.key).length, 2, `${shell} 主密钥只能出现在配置 JSON 一次`);
    assert.equal(command.split(relay.mcpKey).length, 2, `${shell} MCP 密钥只能出现在配置 JSON 一次`);
    assert.ok(command.includes('"packet":"bridge-trae"'));
    assert.ok(command.includes('"autoDecisions":false'));
    assert.match(command, /心跳|heartbeat|online/i);
  }
  assert.match(commands.powershell, /Invoke-WebRequest/);
  assert.match(commands.powershell, /Get-FileHash -Algorithm SHA256/);
  assert.match(commands.powershell, /icacls \$config .*\(R,W\)/);
  assert.match(commands.powershell, /DaxeTraeRemote\.vbs/);
  assert.match(commands.powershell, /start-bridge\.vbs/);
  assert.ok(!commands.powershell.includes('start "" /min'));
  assert.match(commands.powershell, /Start-Sleep -Seconds 45/);
  assert.match(commands.bash, /curl -fsS/);
  assert.match(commands.bash, /sha256sum/);
  assert.match(commands.bash, /chmod 600 "\$CFG"/);
  assert.match(commands.bash, /systemctl --user enable --now daxe-trae-remote\.service/);
  assert.match(commands.bash, /Restart=always/);
  assert.match(commands.bash, /sleep 45/);
  assert.equal(remoteTraeCommand(traeAgent, relay, mixedOrigins, hash, 'bash'), commands.bash);
  assert.equal(remoteTraeCommand('powershell', traeAgent, relay, mixedOrigins, hash), commands.powershell);
  assert.match(remoteTraeLoginCommand('bash'), /--login/);
  assert.match(remoteTraeLoginCommand('bash'), /\$HOME\/\.daxe\/trae-remote\/trae-remote-bridge\.mjs/);
  assert.match(remoteTraeLoginCommand('powershell'), /USERPROFILE/);
});
