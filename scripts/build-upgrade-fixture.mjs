// Installer-only test fixture: same binaries, distinct NSIS version and guide.
import {cpSync,mkdtempSync,readFileSync,writeFileSync,mkdirSync,copyFileSync,rmSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import assert from 'node:assert/strict';
const work=mkdtempSync(join(process.env.PI_SCRATCH_DIR||tmpdir(),'nsis-probe-'));
const out=resolve('target/upgrade-fixture');
const sha=file=>createHash('sha256').update(readFileSync(file)).digest('hex');
try {
 execFileSync('powershell',['-NoProfile','-File','scripts/test-installer.ps1'],{stdio:'inherit'});
 cpSync('target/release/nsis/x64',work,{recursive:true});
 const nsi=join(work,'installer.nsi');
 const guide=join(work,'probe.md');
 writeFileSync(guide,'# INSTALLER TEST ONLY — 0.1.1 (application remains 0.1.0)\n\n'+readFileSync('docs/FIRST-RUN.md','utf8'));
 let script=readFileSync(nsi,'utf8');
 for(const [key,value] of [['VERSION','0.1.0'],['VERSIONWITHBUILD','0.1.0.0']]){
  const line=`!define ${key} "${value}"`;
  assert.equal(script.split(line).length,2);
  script=script.replace(line,line.replace('0.1.0','0.1.1'));
 }
 assert(script.includes('!define OUTFILE "nsis-output.exe"'));
 assert(script.includes('!define ALLOWDOWNGRADES "true"'));
 assert(!guide.includes('$'));
 script=script.replace(/(File \/a "\/oname=FIRST-RUN.md" )"[^"]+"/,`$1"${guide}"`);
 assert(script.includes(`"${guide}"`));
 writeFileSync(nsi,script);
 execFileSync(join(process.env.LOCALAPPDATA,'tauri/NSIS-3.13/makensis.exe'),['/V2','installer.nsi'],{cwd:work,stdio:'inherit'});
 mkdirSync(out,{recursive:true});
 const setup=join(out,'installer-probe-0.1.1.exe');
 copyFileSync(join(work,'nsis-output.exe'),setup);
 const sums=`${sha(setup)}  installer-probe-0.1.1.exe\n${sha(guide)}  FIRST-RUN.md\n`;
 writeFileSync(join(out,'PROBE-SHA256SUMS'),sums);
 console.log('NSIS 0.1.1 installer-only fixture; desktop binaries unchanged\n'+sums);
} finally {rmSync(work,{recursive:true,force:true})}
