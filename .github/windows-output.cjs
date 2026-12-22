const assert = require('node:assert/strict');
const {writeFileSync} = require('node:fs');
const {createHash} = require('node:crypto');
const {runCommand} = require('./packages/local-file-shell/src/shell/runner.ts');
const {ShellProcessManager} = require('./packages/local-file-shell/src/shell/process-manager.ts');
const {ComputerRuntime} = require('./packages/tool-runtime/src/ComputerRuntime.ts');
const old = process.argv[2] === 'baseline';
const message = "'Out-Null' 不是内部或外部命令，也不是可运行的程序\r\n或批处理文件。\r\n";
async function check() {
  assert.equal(process.platform,'win32');
  writeFileSync('emit.cjs',`const buf=Buffer.from(process.argv[2],'hex');
    process.stderr.write(buf.subarray(0,12));
    setTimeout(()=>{process.stderr.write(buf.subarray(12));process.exitCode=255},100)`);
  for (const encoding of ['cp936','utf8']) {
    const hex=encoding==='cp936'?'274f75742d4e756c6c2720b2bbcac7c4dab2bfbbf2cde2b2bfc3fcc1eea3acd2b2b2bbcac7bfc9d4cbd0d0b5c4b3ccd0f20d0abbf2c5fab4a6c0edcec4bcfea1a30d0a':Buffer.from(message).toString('hex');
    const result=await runCommand({command:'node emit.cjs '+hex},{processManager:new ShellProcessManager()});
    assert.equal(result.exit_code,255);
    assert.equal(result.stdout,'');
    class Adapter extends ComputerRuntime {async callService(){return {result,success:true}}}
    const {content}=await new Adapter().runCommand({command:'fixture'});
    const hash=createHash('sha256').update(content).digest('hex').slice(0,20);
    console.log(process.argv[2],encoding,hash,'replacements',content.split('\uFFFD').length-1);
    if(old && encoding==='cp936') assert.equal(hash,'47e1aac0f9467e9d5cc4');
    if(!old) {
      assert.equal(result.stderr,message);
      assert.equal(content,'Command failed with exit code 255\n\nStderr:\n'+message);
    }
  }
  const normal=await runCommand({command:'echo ok'},{processManager:new ShellProcessManager()});
  assert.equal(normal.stdout.trim(),'ok');
}
check().catch(e=>{console.error(e);process.exit(1)});
