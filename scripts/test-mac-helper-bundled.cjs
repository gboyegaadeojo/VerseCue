'use strict';
// Mac only (docs/159): the packaged Mac app must find and start its bundled Bible helper. Before the fix it looked in
// the source folder, because Electron's app.isPackaged is false for a program named "Electron", and the inspection
// said "The Mac Bible helper is not part of this copy of VerseCue". No ProPresenter: the helper is expected to stop
// at the Accessibility permission or at "open ProPresenter", which proves it was found and started.
const {_electron}=require('playwright'),path=require('node:path'),assert=require('node:assert/strict'),{randomUUID}=require('node:crypto');
(async()=>{
 if(process.platform!=='darwin'){console.log('Mac helper check applies to the packaged Mac app only; skipped.');return;}
 const executable=process.argv[2]?path.resolve(process.argv[2]):null;
 if(!executable){console.log('Mac helper check needs the packaged VerseCue.app/Contents/MacOS executable; skipped.');return;}
 const env={...process.env,VERSECUE_AUTOMATION:'1'};delete env.ELECTRON_RUN_AS_NODE;
 const app=await _electron.launch({executablePath:executable,args:[`--user-data-dir=${path.resolve('test-results','mac-helper-'+randomUUID())}`],env});
 try{
  const page=await app.firstWindow();await page.waitForFunction(()=>document.getElementById('message')?.textContent.length>0);
  // Never leave a save dialog open on CI if the helper unexpectedly succeeds.
  await app.evaluate(({dialog})=>{dialog.showSaveDialog=async()=>({canceled:true});});
  const r=await page.evaluate(()=>window.versecue.macInspect());
  const text=r.ok?'saved='+r.value.saved:r.error;
  assert.doesNotMatch(text,/not part of this copy|could not start|runs only in the Mac version/,'the bundled helper was found and started: '+text);
  assert.match(text,/Accessibility|Open ProPresenter|saved=false|inspection stopped/,'the helper answered: '+text);
  console.log('Mac helper found and started from the packaged app: '+text);
 }finally{await app.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
