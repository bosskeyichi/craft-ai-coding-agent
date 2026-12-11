import { WebSocket } from 'ws';

const port = process.argv[2] || '10630';
const ws = new WebSocket('ws://127.0.0.1:' + port + '/api/pty');
let buf = '';
const done = new Promise((resolve) => {
  let phase = 0;
  ws.on('open', () => ws.send(JSON.stringify({ type: 'init', cols: 120, rows: 30 })));
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.type === 'ready') {
      console.log('READY shell=' + msg.shell + ' cwd=' + msg.cwd);
      ws.send(JSON.stringify({ type: 'input', data: 'Write-Output "E2E_$($PSVersionTable.PSVersion.Major)"\r' }));
      return;
    }
    if (msg.type === 'data') {
      buf += msg.data;
      if (phase === 0 && /E2E_5/.test(buf)) {
        phase = 1;
        // 验证 cd 保持：切到上级再取路径
        ws.send(JSON.stringify({ type: 'input', data: 'Set-Location ..; (Get-Location).Path\r' }));
        return;
      }
      if (phase === 1 && /E2E_5[\s\S]*[\\/]mcptest/.test(buf)) {
        phase = 2;
        resolve(true);
      }
      return;
    }
    if (msg.type === 'error') { console.log('ERROR ' + msg.code + ': ' + msg.message); resolve(false); }
  });
  setTimeout(() => resolve(phase === 2), 9000);
});
const ok = await done;
console.log('--- tail ---');
console.log(JSON.stringify(buf.slice(-500)));
console.log('RESULT=' + (ok ? 'PASS' : 'FAIL'));
ws.close();
process.exit(ok ? 0 : 1);
