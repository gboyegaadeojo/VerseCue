'use strict';
// Where the Bible helper lives. Electron's app.isPackaged only checks the program's file name, and the Mac app's
// program is still called "Electron" (VerseCue.app/Contents/MacOS/Electron), so on the Mac it reported "not packaged"
// and VerseCue looked in the source folder. process.defaultApp is set only when started as `electron <folder>`.
const path=require('node:path');
function bibleHelperPath({platform,isPackaged,defaultApp,resourcesPath,desktopDir}){
  const name=platform==='darwin'?'VerseCue.BibleBridge':'VerseCue.BibleBridge.exe';
  const bundled=isPackaged||!defaultApp;
  return bundled?path.join(resourcesPath,'native',name):path.join(desktopDir,'..','native','bin',name);
}
module.exports={bibleHelperPath};
