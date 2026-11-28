'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path');
const {bibleHelperPath}=require('../core/helper-location.cjs');
const res='/Applications/VerseCue.app/Contents/Resources',src='/repo/desktop';

test('the Mac app finds its bundled helper even though Electron reports it as not packaged',()=>{
  // The Mac program is named "Electron", so app.isPackaged is false; it was not started as `electron <folder>`.
  assert.equal(bibleHelperPath({platform:'darwin',isPackaged:false,defaultApp:undefined,resourcesPath:res,desktopDir:src}),path.join(res,'native','VerseCue.BibleBridge'));
});

test('Windows packaged app uses its bundled helper',()=>{
  assert.equal(bibleHelperPath({platform:'win32',isPackaged:true,defaultApp:undefined,resourcesPath:'C:\\VC\\resources',desktopDir:'C:\\VC\\resources\\app\\desktop'}),path.join('C:\\VC\\resources','native','VerseCue.BibleBridge.exe'));
});

test('running from source (electron <folder>) uses the locally built helper',()=>{
  assert.equal(bibleHelperPath({platform:'darwin',isPackaged:false,defaultApp:true,resourcesPath:'/x/electron/Resources',desktopDir:src}),path.join(src,'..','native','bin','VerseCue.BibleBridge'));
  assert.equal(bibleHelperPath({platform:'win32',isPackaged:false,defaultApp:true,resourcesPath:'C:\\x',desktopDir:'C:\\repo\\desktop'}),path.join('C:\\repo\\desktop','..','native','bin','VerseCue.BibleBridge.exe'));
});
