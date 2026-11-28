'use strict';
const {spawn}=require('node:child_process');
const {app,BrowserWindow,ipcMain,dialog,session,systemPreferences,clipboard,powerSaveBlocker,powerMonitor,shell}=require('electron');const {checkForNewRelease,RELEASES_API}=require('../core/update-notice.cjs');
// Keep working while minimized or covered (2026-11-24): never slow down a window that another window covers, such as a
// full-screen ProPresenter, and never lower VerseCue's processing priority in the background. Windows also keep
// backgroundThrottling:false, and listening holds a power-save blocker against app suspension (macOS App Nap).
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');app.commandLine.appendSwitch('disable-renderer-backgrounding');
const {installCudaEngine,checkCudaEngine,OFFICIAL:CUDA_OFFICIAL}=require('../core/cuda-engine.cjs');
const path=require('node:path');
const fs=require('node:fs/promises');
const {pathToFileURL}=require('node:url');
const {Connector}=require('../core/connector.cjs');
const {sameLocalPage}=require('../core/local-page.cjs');
const {bibleHelperPath}=require('../core/helper-location.cjs');
const {PreparedCatalog}=require('../core/prepared-catalog.cjs');
const {SavedBibleWorkflow}=require('../core/saved-bible-workflow.cjs');
const {NativeCopyLedger}=require('../core/native-copy-ledger.cjs');
const {ReferencePassages}=require('../core/reference-passages.cjs');
const {PassageCoordinator}=require('../core/passage-coordinator.cjs');
const {ReferencePreparation}=require('../core/reference-preparation.cjs');
const {Session}=require('../core/session.cjs');
const {referenceMetadataVersions}=require('../core/reference-metadata-versions.cjs');
const {LocalSpeech}=require('../core/stt.cjs');
const {speechEvidence}=require('../core/speech-evidence.cjs');
const {CitationStabilizer}=require('../core/citation-stabilizer.cjs');
const store=require('../core/settings.cjs');
// The whisper.cpp release bundled with this version (scripts/bundle-local-speech.cjs). The guided NVIDIA engine is kept
// across an update only while it is the same release.
const BUNDLED_WHISPER_RELEASE='whisper-b5454';
const {ConfigurationTransition}=require('../core/configuration-transition.cjs');
const {LocalControlAPI}=require('../core/control-api.cjs');
const {BiblePreparation}=require('../core/bible-preparation.cjs');
const {PreparationController}=require('../core/preparation-controller.cjs');
const {Profiles}=require('../core/profiles.cjs');
const {CaptureLease}=require('../core/capture-lease.cjs');
const {PowerRecovery}=require('../core/power-recovery.cjs');
const {GuardedAuto}=require('../core/guarded-auto.cjs');const {AudioLossPolicy}=require('../core/audio-loss-policy.cjs');const {verifyRelease,loadTrustedKeys}=require('../core/update-verify.cjs');
const connector=new Connector();const catalog=new PreparedCatalog(connector);const service=new Session(connector);const speech=new LocalSpeech();
// Book-name hints (NR-022): optional, off by default; read for each phrase from the current settings.
speech.hintFor=()=>settings?.speechHints===true?require('../core/speech-hints.cjs').SPEECH_HINT:null;
const citationStabilizer=new CitationStabilizer({onExpire:()=>{service.speechStabilization={state:'expired',reason:'Incomplete reference expired. Repeat the full book, chapter and verse.'};service.notify();}});
function resetSpeechStabilization(){citationStabilizer.reset();service.speechStabilization={state:'idle'};}
const automatic=new GuardedAuto(service);const audioLoss=new AudioLossPolicy();
let nativeCopyLedger=null;
const referencePassages=new ReferencePassages({connector,catalog,getRangeLimit:()=>service.maxPassageVerses,knownClipping:(base,id,fingerprint)=>nativeCopyLedger?.knownClipping(base,id,fingerprint)===true,knownNativeCopy:(base,id,fingerprint)=>nativeCopyLedger?.hasVerifiedCopy(base,id,fingerprint)===true});
const speculations=new Map();
let preparation,preparationController,savedBible,passageCoordinator,referencePreparation,reviewOwnerId=null,preparationOwner=null,suspensionBlocker=null;
function updateBackgroundCapture(active){if(active&&suspensionBlocker===null)suspensionBlocker=powerSaveBlocker.start('prevent-app-suspension');if(!active&&suspensionBlocker!==null){powerSaveBlocker.stop(suspensionBlocker);suspensionBlocker=null;}}
const capture=new CaptureLease({canStart:()=>!service.recovery?.required&&!service.stopped&&service.mode!=='paused'&&!speech.busy&&!preparation?.busy&&!savedBible?.busy&&!passageCoordinator?.busy,onStop:()=>{resetSpeechStabilization();automatic.cancel();speech.cancel();updateBackgroundCapture(false);},onChange:value=>{updateBackgroundCapture(value.active);service.capture={...value,backgroundProtected:suspensionBlocker!==null&&powerSaveBlocker.isStarted(suspensionBlocker)};service.notify();}});
function cancelPreparation(){reviewOwnerId=null;referencePreparation?.cancel();if(passageCoordinator)passageCoordinator.cancel();else savedBible?.cancel();preparation?.cancel();}
async function ownedPreparation(event,operation){if(preparationOwner)throw new Error('Another window is preparing a Bible passage');const owner={id:event.sender.id};preparationOwner=owner;try{const result=await operation();if(['review-required','part-shown','readback-matched','auto-approved'].includes(result?.phase))reviewOwnerId=owner.id;return result;}finally{if(preparationOwner===owner)preparationOwner=null;}}
function cancelAudio(){referencePreparation?.configure(false);automatic.cancel();capture.cancel();}
async function prepareBible(reference,translation,guard=()=>true){
  if(!preparationController)throw new Error('Preparation controller is not ready');if(savedBible?.busy||passageCoordinator?.busy)throw new Error('Finish the passage preparation first');return preparationController.prepare(reference,translation,guard);
}
async function reviewApiPassage(id,guard){
  if(!passageCoordinator||!guard())throw Error('Passage review is unavailable or revoked');
  const owner=[...windows].find(win=>!win.isDestroyed()&&capture.owns(win.webContents.id))??mainWindow;
  if(!owner||owner.isDestroyed()||owner.webContents.isDestroyed())throw Error('Open the VerseCue workspace to review a passage');
  automatic.cancel();return ownedPreparation({sender:owner.webContents},()=>passageCoordinator.prepare(id,{additionalGuard:guard}));
}
const privateApi=new LocalControlAPI(service,{onStop:()=>{cancelAudio();cancelPreparation();connector.arm(false);service.stop();},onPrepare:prepareBible,onReview:reviewApiPassage,onRevoke:()=>cancelPreparation(),onEvent:code=>{if(code==='PRIVATE_API_REFERENCE_REVIEW')resetSpeechStabilization();service.log(code);service.notify();}});
const configurationTransition=new ConfigurationTransition({enterSafe:()=>{cancelAudio();cancelPreparation();connector.arm(false);connector.mappings.clear();service.setMode('paused');service.configure({translation:service.translation,dryRun:true});return privateApi.stop();}});
async function changeConfiguration(operation,{restoreMode=true}={}){const previousMode=service.mode==='auto'?'confirm':service.mode;return configurationTransition.run(async()=>{const result=await operation();service.settingsRecoveryRequired=false;service.notify();if(restoreMode&&!service.stopped&&!service.recovery?.required&&service.mode==='paused')service.setMode(previousMode);return result;});}
let macHelper=null,settings,settingsFile,profiles,mainWindow,compactWindow,healthTimer,healthBusy=false,healthFailures=0,healthFailingSince=0;const windows=new Set();
const ui=pathToFileURL(path.join(__dirname,'../ui/index.html')).href;
const isUi=url=>sameLocalPage(url,ui);
function trusted(e){if(!windows.has(BrowserWindow.fromWebContents(e.sender))||e.senderFrame!==e.sender.mainFrame||!isUi(e.senderFrame.url))throw new Error('Untrusted caller');}
// NR-010: saved Auto start preference and hold window. Start mode applies only at launch/reset (Session.applyStartMode).
function applySessionPreferences(){automatic.configureDelay(settings.autoHoldMs);service.startMode=settings.startMode;service.chapterContext=settings.chapterContext!==false;service.volunteerRange=settings.volunteerRange==='from-verse'?'from-verse':'chapter';service.earlyPreparation=settings.earlyPreparation!==false;}
function handler(name,callback,{withEvent=false}={}){ipcMain.handle(name,async(e,...args)=>{try{trusted(e);if(configurationTransition.busy&&!['state','settings','quote-status','private-api-status','profiles-list','window-identity','audio-stop','private-api-stop','command'].includes(name))throw Error('Settings are changing; wait for setup to finish');return {ok:true,value:await callback(...(withEvent?[e,...args]:args))};}catch(error){return {ok:false,error:error.message};}});}
function createWindow(compact=false){
  const win=new BrowserWindow({width:compact?450:1280,height:compact?630:900,minWidth:compact?360:800,minHeight:550,title:'VerseCue',icon:path.join(__dirname,'..','assets','icons','versecue-256.png'),backgroundColor:'#10151d',show:false,alwaysOnTop:compact,webPreferences:{preload:path.join(__dirname,'preload.cjs'),nodeIntegration:false,contextIsolation:true,sandbox:true,webSecurity:true,backgroundThrottling:false}});
  windows.add(win);win.setMenuBarVisibility(false);win.webContents.setWindowOpenHandler(()=>({action:'deny'}));win.webContents.on('will-navigate',e=>e.preventDefault());const captureOwnerId=win.webContents.id;
  const releaseUnavailableOwner=code=>{const approved=[...connector.mappings].filter(([,map])=>map.autoApproval===true&&map.ownerId===captureOwnerId);if(!capture.owns(captureOwnerId)&&preparationOwner?.id!==captureOwnerId&&reviewOwnerId!==captureOwnerId&&!referencePreparation?.owns(captureOwnerId)&&!approved.length)return;for(const [key]of approved)connector.mappings.delete(key);cancelAudio();cancelPreparation();privateApi.stop().catch(()=>{});connector.arm(false);service.setMode('paused');service.log(code,'warning');service.notify();};
  win.webContents.on('render-process-gone',()=>releaseUnavailableOwner('AUDIO_OWNER_RENDERER_GONE'));
  win.webContents.on('did-start-navigation',details=>{if(details.isMainFrame)releaseUnavailableOwner('AUDIO_OWNER_RELOADED');});
  win.on('closed',()=>{releaseUnavailableOwner('AUDIO_OWNER_CLOSED');windows.delete(win);if(compact)compactWindow=null;});win.once('ready-to-show',()=>win.show());win.loadURL(ui+(compact?'?compact=1':''));return win;
}
let enforcingSafeCapture=false;
function update(){if(referencePreparation)service.referencePreparation=referencePreparation.status();if(!enforcingSafeCapture&&capture.snapshot().active&&(service.stopped||service.mode==='paused'||service.recovery?.required||(['input-test','accuracy-check'].includes(capture.purpose)&&(!service.dryRun||service.mode!=='suggest')))){enforcingSafeCapture=true;try{cancelAudio();}finally{enforcingSafeCapture=false;}}for(const win of windows)if(!win.isDestroyed())win.webContents.send('state-update',service.snapshot());}
service.on('change',update);
async function choose(kind){
  if(speech.busy)throw new Error('Stop recognition before changing speech files');
  const result=await dialog.showOpenDialog(mainWindow,{title:kind==='worker'?'Select trusted whisper-cli executable':'Select local Whisper GGML model',properties:['openFile'],filters:kind==='model'?[{name:'Whisper model',extensions:['bin']}]:[]});
  if(result.canceled)return null;const file=result.filePaths[0];const stat=await fs.stat(file);if(!stat.isFile())throw new Error('Select a file');
  return changeConfiguration(async()=>{if(speech.busy)throw Error('Recognition is stopping; retry in a moment');const next={...settings,[kind==='worker'?'executable':'model']:file};settings=await store.save(settingsFile,next);speech.configure(settings.executable,settings.model,settings.speechMode,settings.speechAcceleration);return settings;});
}
const fileExists=async file=>{if(!file)return false;try{await fs.access(file);return true;}catch{return false;}};
// Guided NVIDIA engine: the operator downloads the two official archives; VerseCue verifies, unpacks and checks them.
async function setupCudaEngine(){
  if(process.platform!=='win32')throw Error('The NVIDIA engine is for Windows PCs with an NVIDIA graphics card. Macs already use the graphics chip through the built-in engine.');
  if(speech.busy)throw Error('Stop listening before changing the speech engine');
  if(!await fileExists(settings.model))throw Error('The speech model is missing. Choose the model in Settings > Speech first.');
  const result=await dialog.showOpenDialog(mainWindow,{title:'Choose the two downloaded ZIP files (whisper.cpp CUDA and NVIDIA cuBLAS)',properties:['openFile','multiSelections'],filters:[{name:'ZIP archives',extensions:['zip']}]});
  if(result.canceled)return null;
  const {executable}=await installCudaEngine(result.filePaths,{root:path.join(app.getPath('userData'),'speech-engines')});
  const check=await checkCudaEngine(executable,settings.model);
  if(!check.ok){service.log('CUDA_ENGINE_CHECK_FAILED','warning');return {ok:false,reason:check.reason+' VerseCue is still using the built-in engine.',settings};}
  const saved=await changeConfiguration(async()=>{if(speech.busy)throw Error('Recognition is stopping; retry in a moment');settings=await store.save(settingsFile,{...settings,executable,speechAcceleration:'gpu'});speech.configure(settings.executable,settings.model,settings.speechMode,settings.speechAcceleration);speech.warmedUp=true;return settings;});
  service.log('CUDA_ENGINE_SELECTED','info');return {ok:true,device:check.device,elapsedMs:check.elapsedMs,settings:saved};
}
// Which engine and model are in use, in plain terms, for Settings > Speech (2026-11-24 user report: confusing settings).
// Large-v3-turbo (NR-025): bundled beside base.en and used on a working graphics chip, only with VerseCue's own model.
const GPU_MODEL_FILE='ggml-large-v3-turbo-q5_0.bin';
function bundledGpuModel(){const dir=path.join(process.resourcesPath,'speech'),file=path.join(dir,GPU_MODEL_FILE);if(typeof settings?.model!=='string'||path.resolve(path.dirname(settings.model)).toLowerCase()!==path.resolve(dir).toLowerCase())return null;try{require('node:fs').accessSync(file);return file;}catch{return null;}}
function speechEngineSummary(){const dir=path.resolve(path.join(process.resourcesPath,'speech')).toLowerCase(),inside=file=>typeof file==='string'&&path.resolve(path.dirname(file)).toLowerCase()===dir;const cuda=typeof settings?.executable==='string'&&/speech-engines/i.test(settings.executable);const active=speech.activeModel?.()??settings?.model;return {builtIn:inside(settings?.executable)&&inside(settings?.model),cuda,modelName:typeof settings?.model==='string'?path.basename(settings.model):null,activeModel:typeof active==='string'?path.basename(active):null,gpuModelAvailable:Boolean(speech.gpuModel)};}
async function useBuiltInEngine(){
  if(speech.busy)throw Error('Stop listening before changing the speech engine');
  const dir=path.join(process.resourcesPath,'speech'),worker=path.join(dir,process.platform==='win32'?'whisper-cli.exe':'whisper-cli');
  if(!await fileExists(worker))throw Error('The built-in speech engine is not part of this copy of VerseCue. Choose an engine in Settings > Speech.');
  return changeConfiguration(async()=>{if(speech.busy)throw Error('Recognition is stopping; retry in a moment');const model=path.join(dir,'ggml-base.en.bin');settings=await store.save(settingsFile,{...settings,executable:worker,...(await fileExists(model)?{model}:{})});speech.configure(settings.executable,settings.model,settings.speechMode,settings.speechAcceleration);return settings;});
}
async function bootstrap(){
  await fs.mkdir(app.getPath('userData'),{recursive:true});await speech.initializeScratch(path.join(app.getPath('userData'),'speech-scratch'));
  settingsFile=path.join(app.getPath('userData'),'settings.json');const loaded=await store.load(settingsFile);settings=loaded.settings;service.settingsRecoveryRequired=loaded.recovered;
  profiles=new Profiles(path.join(app.getPath('userData'),'profiles.json'));
  const helper=bibleHelperPath({platform:process.platform,isPackaged:app.isPackaged,defaultApp:process.defaultApp,resourcesPath:process.resourcesPath,desktopDir:__dirname});macHelper=process.platform==='darwin'?helper:null;
  let helperExists=false;try{await fs.access(helper);helperExists=true;}catch{}
  preparation=new BiblePreparation({helper:helperExists?helper:null,persistent:true});
  preparationController=new PreparationController({service,connector,speech:{cancel:cancelAudio},cancelRecognition:()=>{resetSpeechStabilization();speech.interrupt();},preparation,getTranslation:()=>settings.translation});
  nativeCopyLedger=new NativeCopyLedger(path.join(app.getPath('userData'),'native-copy-ledger.json'));await nativeCopyLedger.load();
  if(nativeCopyLedger.failure)service.log('NATIVE_COPY_LEDGER_UNVERIFIED','warning');
  savedBible=new SavedBibleWorkflow({service,connector,catalog,controller:preparationController,ledger:nativeCopyLedger,onPreparedCopy:receipt=>referencePassages.rememberNativeCopy(receipt),onUncertain:()=>referencePreparation?.revokeNative()});
  passageCoordinator=new PassageCoordinator({service,connector,resolver:referencePassages,savedBible,onChange:value=>{service.passagePreparation=value;service.notify();}});
  referencePreparation=new ReferencePreparation({service,coordinator:passageCoordinator,nativeReadiness:()=>savedBible.readiness(),canPrepare:()=>!preparationOwner&&(!passageCoordinator.busy||Boolean(passageCoordinator.early))&&!savedBible.busy&&!preparation.busy&&!service.busy&&!service.operationOwner,prepare:(id,event,{chapter=false,...options}={})=>ownedPreparation(event,()=>chapter?passageCoordinator.prepareChapter(id,options):passageCoordinator.prepare(id,options)),onChange:value=>{service.referencePreparation=value;service.notify();}});
  if(nativeCopyLedger.status().uncertainReservations>0)referencePreparation.revokeNative();
  const recovery=new PowerRecovery({service,connector,cancelAudio,cancelPreparation:()=>cancelPreparation(),revokeApi:()=>privateApi.stop(),getTarget:()=>settings});
  powerMonitor.on('suspend',()=>recovery.handle('suspend'));powerMonitor.on('resume',()=>recovery.handle('resume'));
  // Optional verified offline resources are local development-package assets,
  // not downloaded or executed automatically during startup.
  const speechDir=path.join(process.resourcesPath,'speech');
  const bundledWorker=path.join(speechDir,process.platform==='win32'?'whisper-cli.exe':'whisper-cli');
  // A saved engine from an older, moved or deleted copy is replaced by this version's bundled engine.
  // An engine the operator chose that still exists is never replaced.
  const exists=async file=>{if(!file)return false;try{await fs.access(file);return true;}catch{return false;}};
  const savedMissing=Boolean(settings.executable||settings.model)&&!((await exists(settings.executable))&&(await exists(settings.model)));
  // The built-in engine or model of a different VerseCue copy (an older ZIP still in Downloads, say) is replaced by this
  // version's own, so an update never keeps using files from the old copy (2026-11-24 user report).
  const otherCopy=file=>typeof file==='string'&&/[\\/]resources[\\/]speech[\\/](?:whisper-cli(?:\.exe)?|ggml-base\.en\.bin)$/i.test(file)&&path.resolve(path.dirname(file)).toLowerCase()!==path.resolve(speechDir).toLowerCase();
  const savedOtherCopy=otherCopy(settings.executable)||otherCopy(settings.model);
  // Every new VerseCue version uses the speech engine and model it ships with (2026-11-24 user decision): on the first
  // start after an update, saved engine and model paths are reset to this version's own. The one exception is the NVIDIA
  // engine from VerseCue's guided setup while it is the same whisper.cpp release as the built-in engine.
  const newVersion=settings.speechEngineVersion!==app.getVersion();
  const guidedCuda=typeof settings.executable==='string'&&settings.executable.includes(require('../core/cuda-engine.cjs').ENGINE_FOLDER)&&require('../core/cuda-engine.cjs').ENGINE_FOLDER.startsWith(BUNDLED_WHISPER_RELEASE+'-');
  let speechChanged=false;
  if(!settings.executable&&!settings.model||savedMissing||savedOtherCopy||newVersion){
    const bundledModel=path.join(speechDir,'ggml-base.en.bin');
    if(await exists(bundledWorker)&&await exists(bundledModel)){
      const keepCuda=guidedCuda&&!savedMissing&&await exists(settings.executable);
      if(!keepCuda)settings.executable=bundledWorker;settings.model=bundledModel;settings.speechEngineVersion=app.getVersion();speechChanged=true;
      if(savedMissing)service.log('SPEECH_ENGINE_REPLACED_MISSING','warning');else if(savedOtherCopy)service.log('SPEECH_ENGINE_REPLACED_OLD_COPY','info');else if(newVersion)service.log('SPEECH_ENGINE_UPDATED_WITH_APP','info');
    }
  }
  if(speechChanged&&!service.settingsRecoveryRequired){try{settings=await store.save(settingsFile,settings);}catch{service.log('SPEECH_ENGINE_UPDATE_NOT_SAVED','warning');}}
  // Out of the box (NR-017): with no input chosen, use the computer's default microphone (channel 1).
  if(!settings.audioDevice)settings.audioDevice='default';
  connector.configure(settings.host,settings.port);service.configure({translation:settings.translation,dryRun:true,duplicateCooldownSeconds:settings.duplicateCooldownSeconds,maxPassageVerses:settings.maxPassageVerses});applySessionPreferences();speech.configure(settings.executable,settings.model,settings.speechMode,settings.speechAcceleration);if(!service.settingsRecoveryRequired)service.applyStartMode();
  if(loaded.recovered)service.log('CORRUPT_SETTINGS_RECOVERED','warning');
  session.defaultSession.setPermissionRequestHandler(async(webContents,permission,callback,details)=>{
    const win=BrowserWindow.fromWebContents(webContents);const local=windows.has(win)&&isUi(webContents.getURL());
    if(!local||permission!=='media'||!details.mediaTypes?.includes('audio')||details.mediaTypes.includes('video'))return callback(false);
    if(process.platform==='darwin')return callback(await systemPreferences.askForMediaAccess('microphone'));callback(true);
  });
  session.defaultSession.setPermissionCheckHandler((webContents,permission,origin,details)=>windows.has(BrowserWindow.fromWebContents(webContents))&&isUi(webContents?.getURL())&&permission==='media'&&details.mediaType==='audio');
  // Renderer needs local assets only. All ProPresenter traffic is mediated by the core.
  session.defaultSession.webRequest.onBeforeRequest((details,callback)=>callback({cancel:!details.url.startsWith('file://')&&!details.url.startsWith('devtools://')}));
  handler('state',()=>service.snapshot());handler('settings',()=>settings);
  handler('settings-backups',()=>store.backups(settingsFile));
  handler('restore-settings-backup',options=>{if(options?.acknowledged!==true)throw Error('Review and acknowledge the saved setup before restoring');return changeConfiguration(async()=>{if(speech.busy)throw Error('Recognition is stopping; retry in a moment');settings=await store.restore(settingsFile,{slot:options.slot,fingerprint:options.fingerprint});connector.configure(settings.host,settings.port);speech.configure(settings.executable,settings.model,settings.speechMode,settings.speechAcceleration);service.configure({translation:settings.translation,dryRun:true,duplicateCooldownSeconds:settings.duplicateCooldownSeconds,maxPassageVerses:settings.maxPassageVerses});applySessionPreferences();service.log('SETTINGS_BACKUP_RESTORED');return settings;},{restoreMode:false});});
  handler('quote-status',()=>service.quoteStatus());
  handler('quote-enable',enabled=>service.enableQuotes(enabled));
  handler('quote-import',async options=>{
    if(options?.rightsAcknowledged!==true)throw new Error('Acknowledge permission to use this local passage text');
    const result=await dialog.showOpenDialog(mainWindow,{title:'Import a local, rights-cleared passage index',properties:['openFile'],filters:[{name:'Passage index JSON',extensions:['json']}]});if(result.canceled)return service.quoteStatus();
    const file=result.filePaths[0],stat=await fs.stat(file);if(!stat.isFile()||stat.size>16000000)throw new Error('Quote index must be a JSON file of at most 16 MB');
    const bytes=await fs.readFile(file,'utf8');if(bytes.length>16000000)throw new Error('Quote index too large');return service.loadQuoteIndex(JSON.parse(bytes.replace(/^\uFEFF/,'')),true);
  });
  handler('window-identity',event=>({id:event.sender.id}),{withEvent:true});
  handler('audio-start',(event,options)=>{
    const purpose=options?.purpose??'recognition';
    if(purpose==='input-test'||purpose==='accuracy-check'){if(options?.authorized!==true)throw Error('Explicit authorization for the selected feed is required');if(capture.snapshot().active||!capture.canStart())throw Error('Stop existing capture and finish preparation before testing input');if(!service.dryRun||service.mode==='auto')throw Error('Return to dry run before testing the input');service.setMode('suggest');}
    return capture.acquire(event.sender.id,options?.authorized,purpose);
  },{withEvent:true});
  handler('audio-stop',event=>capture.release(event.sender.id),{withEvent:true});
  // Accuracy check (NR-022): each phrase the operator reads is recognised twice, without and with book-name hints, and
  // scored against the expected reference. It never reaches the session, candidates, Auto, preparation or output.
  handler('accuracy-prompts',()=>{const data=require('../core/data/accuracy-prompts.json');return {prompts:data.prompts,withoutReferences:data.withoutReferences};});
  handler('accuracy-transcribe',async(event,samples,expected)=>{
    if(!capture.owns(event.sender.id)||capture.purpose!=='accuracy-check')throw Error('Start the accuracy check first');
    if(expected!==null&&(typeof expected!=='string'||expected.length>60))throw Error('Invalid expected reference');
    const {parse}=require('../core/parser.cjs'),{SPEECH_HINT}=require('../core/speech-hints.cjs'),leaseEpoch=capture.epoch;
    const score=result=>{const refs=parse(result.text,{defaultTranslation:'KJV',maxVerses:176}).references.filter(r=>r.valid!==false);const labels=refs.map(r=>r.label);
      const outcome=expected?(labels.length===1&&labels[0]===expected?'correct':labels.length?'wrong':'missed'):(labels.length?'invented':'none');
      return {text:String(result.text).trim().slice(0,300),references:labels,approximate:refs.some(r=>r.issues.some(i=>/approximately/.test(i))),outcome,elapsedMs:result.elapsedMs};};
    const plain=score(await speech.transcribe(samples,{hint:null}));if(capture.epoch!==leaseEpoch)throw Error('Accuracy check stopped');
    const hinted=score(await speech.transcribe(samples,{hint:SPEECH_HINT}));if(capture.epoch!==leaseEpoch)throw Error('Accuracy check stopped');
    return {plain,hinted};
  },{withEvent:true});
  // Saves the check's results, and the recordings only when the operator ticks that box, to a folder they choose.
  // Recordings use the evaluator's format (WAV files and labels.json) for scripts/evaluate-speech-hints.cjs.
  handler('accuracy-save',async payload=>{
    const rows=payload?.rows;if(!Array.isArray(rows)||rows.length<1||rows.length>80)throw Error('Nothing to save');
    const pick=await dialog.showOpenDialog(mainWindow,{title:'Choose a folder for the accuracy check',properties:['openDirectory','createDirectory']});if(pick.canceled||!pick.filePaths[0])return {saved:false};
    const folder=path.join(pick.filePaths[0],'VerseCue-accuracy-'+new Date().toISOString().slice(0,19).replace(/[:T]/g,'-'));await fs.mkdir(folder);
    const {wav}=require('../core/stt.cjs');const labels=[];
    for(const [i,row] of rows.entries()){
      if(typeof row?.say!=='string'||row.say.length>120||!(row.expected===null||typeof row.expected==='string'))throw Error('Invalid accuracy result');
      const entry={say:row.say,expected:row.expected,plain:row.plain??null,hinted:row.hinted??null};
      if(payload.includeRecordings===true&&Array.isArray(row.samples)){const file=`clip-${String(i+1).padStart(3,'0')}.wav`;await fs.writeFile(path.join(folder,file),wav(row.samples));entry.file=file;}
      labels.push(entry);
    }
    await fs.writeFile(path.join(folder,payload.includeRecordings===true?'labels.json':'results.json'),JSON.stringify(labels,null,1));return {saved:true,folder};
  });
  handler('profiles-list',()=>profiles.list());
  handler('profiles-save',name=>profiles.save(name,settings));
  handler('profiles-remove',id=>profiles.remove(id));
  handler('profiles-load',id=>changeConfiguration(async()=>{
    if(speech.busy)throw new Error('Recognition is stopping; retry profile load in a moment');
    const incoming=await profiles.get(id);incoming.startMode=settings.startMode;settings=await store.save(settingsFile,incoming);connector.configure(settings.host,settings.port);speech.configure(settings.executable,settings.model,settings.speechMode,settings.speechAcceleration);service.configure({translation:settings.translation,dryRun:true,duplicateCooldownSeconds:settings.duplicateCooldownSeconds,maxPassageVerses:settings.maxPassageVerses});applySessionPreferences();return settings;
  },{restoreMode:false}));
  handler('private-api-status',()=>({...privateApi.status(),nativePreparationAvailable:preparation.available()}));
  handler('private-api-start',async options=>{if(options?.allowPreparation&&!preparation.available())throw new Error('Native preparation is unavailable on this platform/build');return {...await privateApi.start(options),nativePreparationAvailable:preparation.available()};});
  handler('private-api-stop',()=>privateApi.stop());
  handler('private-api-copy-token',()=>{if(!privateApi.accepting||!privateApi.token)throw new Error('Enable the private API first');clipboard.writeText(privateApi.token);return true;});
  handler('save-settings',value=>{const valid=store.validateSettings(value);return changeConfiguration(async()=>{if(speech.busy)throw new Error('Recognition is stopping; retry in a moment');settings=await store.save(settingsFile,valid);connector.configure(settings.host,settings.port);speech.configure(settings.executable,settings.model,settings.speechMode,settings.speechAcceleration);service.configure({translation:settings.translation,dryRun:true,duplicateCooldownSeconds:settings.duplicateCooldownSeconds,maxPassageVerses:settings.maxPassageVerses});applySessionPreferences();return settings;});});
  handler('choose-worker',()=>choose('worker'));handler('cuda-setup',()=>setupCudaEngine());handler('cuda-builtin',()=>useBuiltInEngine());handler('cuda-open-downloads',async()=>{for(const source of Object.values(CUDA_OFFICIAL))await shell.openExternal(source.page);return true;});handler('choose-model',()=>choose('model'));
  handler('command',async(event,command,payload)=>{
    if(configurationTransition.busy&&!['stop','reset'].includes(command))throw Error('Settings are changing; wait for setup to finish');
    switch(command){
      case 'ingest':{if(typeof payload?.text!=='string')throw new Error('Invalid reference');resetSpeechStabilization();if(preparation.busy||savedBible?.busy||passageCoordinator?.busy||passageCoordinator?.review||passageCoordinator?.active)cancelPreparation();const candidates=await service.ingestChecked(payload.text,{manual:true});referencePreparation.consider(candidates,event);return candidates;}
      case 'audio-loss':{if(!capture.owns(event.sender.id)||!['overflow','stale','clipping','capture-gap'].includes(payload?.reason)||!Number.isSafeInteger(payload.samples)||payload.samples<1)throw Error('Invalid audio discontinuity');resetSpeechStabilization();automatic.cancel();cancelPreparation();service.invalidate();if(service.mode==='auto'){const loss=audioLoss.record(service.clock());if(loss.pauseAuto){connector.arm(false);service.setMode('paused');service.log('AUTO_PAUSED_PERSISTENT_AUDIO_LOSS','warning');}else service.autoStatus={state:'review',reason:'Audio was dropped. Auto continues with the next complete reference heard without loss.'};}service.log('AUDIO_LOSS_CONTEXT_RESET','warning');service.notify();return true;}
      case 'quote-public-domain':return service.loadPublicDomainQuotes();
      case 'reference-preparation':if(service.stopped||service.recovery?.required)throw Error('Resume Confirm before enabling preparation');return referencePreparation.configure(payload,event.sender.id);
      case 'reconcile-native-copies':return ownedPreparation(event,async()=>{
        if(service.busy||service.operationOwner||service.stopped||service.recovery?.required)throw Error('Resume Confirm and finish pending operations before checking managed copies');
        const owner={},target=connector.generation,base=connector.base,generation=service.generation,deadline=performance.now()+8000;nativeCopyLedger.targetKey(base);service.operationOwner=owner;
        const valid=()=>!event.sender.isDestroyed()&&connector.generation===target&&connector.base===base&&service.generation===generation&&!service.stopped&&!service.recovery?.required&&performance.now()<deadline;
        const check=()=>{if(!valid())throw Error('Managed-copy catalog check canceled or expired');};
        try{const libraries=await catalog.libraries();check();if(libraries.length>10)throw Error('Too many libraries for a complete bounded copy check');const ids=new Set();for(const library of libraries){const rows=await catalog.presentations(library.uuid);check();if(rows.length>1000)throw Error('Library exceeds the bounded managed-copy check');for(const row of rows)ids.add(row.uuid);}check();const result=await nativeCopyLedger.reconcile(base,ids,valid);service.log('NATIVE_COPY_LEDGER_RECONCILED');return result;}
        finally{if(service.operationOwner===owner)service.operationOwner=null;service.notify();}
      });
      case 'mode':cancelAudio();cancelPreparation();return service.setMode(payload);
      case 'enable-auto':audioLoss.reset();if(preparation.busy||savedBible?.busy||passageCoordinator?.busy)throw new Error('Finish Bible preparation before enabling Auto');referencePreparation.configure(false);resetSpeechStabilization();automatic.cancel();speech.cancel();return service.enableAuto({acknowledged:payload?.acknowledged===true,citationPolicy:payload?.citationPolicy??'explicit-command',acknowledgeBareCitations:payload?.acknowledgeBareCitations===true,ownerId:event.sender.id});
      case 'stop':cancelAudio();cancelPreparation();connector.arm(false);return service.stop();
      case 'resume':cancelPreparation();return service.resume();
      case 'reset':audioLoss.reset();cancelAudio();cancelPreparation();connector.arm(false);return service.reset();
      case 'hold-auto':return automatic.hold();
      case 'prepare-bible':if(payload?.acknowledgeFocusChange!==true)throw new Error('Acknowledge experimental preparation and focus change');return ownedPreparation(event,()=>prepareBible(payload.reference,settings.translation));
      case 'prepare-save-candidate':{
        if(payload?.acknowledgeFocusChange!==true||payload?.acknowledgeCreateCopy!==true)throw new Error('Acknowledge focus changes and creation of a saved Bible copy');
        return ownedPreparation(event,()=>savedBible.prepareCandidate(payload.id,{libraryId:payload.libraryId??null}));
      }
      case 'prepare-candidate':{
        if(payload?.acknowledgeFocusChange!==true)throw new Error('Acknowledge experimental preparation and focus change');
        if(savedBible?.busy)throw new Error('Finish the saved-copy preparation first');
        return ownedPreparation(event,()=>preparationController.prepareCandidate(payload.id));
      }
      case 'reject':cancelPreparation();return service.reject(payload);
      case 'navigate':cancelPreparation();return service.navigate(payload?.id,payload?.direction);
      case 'send':return service.send(payload);
      case 'test':try{return await connector.test();}finally{service.notify();}
      case 'cancel-passage-preparation':cancelPreparation();return true;
      case 'advance-passage':automatic.cancel();return ownedPreparation(event,()=>passageCoordinator.advance(payload?.activeToken));
      case 'passage-thumbnail':return passageCoordinator.thumbnail(payload?.reviewToken,payload?.partIndex);
      case 'rebuild-clipped-passage':automatic.cancel();return ownedPreparation(event,()=>passageCoordinator.rebuildClipped(payload?.reviewToken,{formattingCorrected:payload?.formattingCorrected===true,acknowledgeFocusChange:payload?.acknowledgeFocusChange===true,acknowledgeCreateCopy:payload?.acknowledgeCreateCopy===true}));
      case 'confirm-passage':automatic.cancel();return ownedPreparation(event,()=>passageCoordinator.confirm(payload?.reviewToken,{verified:payload?.verified===true,acknowledgeTestOutput:payload?.acknowledgeTestOutput===true}));
      case 'approve-passage-auto':if(referencePreparation.status().running)throw Error('Wait for detected preparation to finish before approving Auto');referencePreparation.configure(false);automatic.cancel();return ownedPreparation(event,()=>passageCoordinator.approveAuto(payload?.reviewToken,{verified:payload?.verified===true,acknowledgeTestOutput:payload?.acknowledgeTestOutput===true,acknowledgeAuto:payload?.acknowledgeAuto===true,ownerId:event.sender.id}));
      case 'prepare-passage-candidate':automatic.cancel();return ownedPreparation(event,()=>passageCoordinator.prepare(payload?.id,{acknowledgeFocusChange:payload?.acknowledgeFocusChange===true,acknowledgeCreateCopy:payload?.acknowledgeCreateCopy===true,selectedUuid:payload?.selectedUuid??null,expectedFingerprint:payload?.expectedFingerprint??null}));
      case 'resolve-candidate':return referencePassages.findCandidate(service,payload?.id);
      case 'catalog-libraries':return catalog.libraries();
      case 'catalog-presentations':return catalog.presentations(payload);
      case 'catalog-cues':return catalog.cues(payload);
      case 'map':return connector.prepare(payload);
      case 'dry-run':cancelPreparation();connector.arm(false);service.configure({dryRun:true,translation:settings.translation});return;
      case 'arm':if(service.recovery?.required)throw new Error('Complete wake connection preflight and resume first');if(payload!==true)throw new Error('Explicit test-target acknowledgment required');if(preparation.busy||savedBible?.busy)throw new Error('Finish or cancel Bible preparation before arming output');connector.arm(true);service.configure({dryRun:false,translation:settings.translation});return;
      default:throw new Error('Unknown command');
    }
  },{withEvent:true});
  handler('audio',async(event,samples,metadata)=>{
    if(!capture.owns(event.sender.id))throw new Error('This window does not own an authorized audio session');
    if(capture.purpose!=='recognition')throw Error('Input test is meter-only; recognition is disabled');
    if(service.stopped||service.mode==='paused')throw new Error('Listening is paused');const epoch=service.generation,receivedAt=service.clock(),leaseEpoch=capture.epoch;
    const sameLease=()=>capture.epoch===leaseEpoch&&capture.owns(event.sender.id);
    const stillAuthorized=()=>sameLease()&&epoch===service.generation&&!service.stopped&&service.mode!=='paused';
    // Early recognition (NR-027): the window starts recognising a phrase after 0.3 s of silence, before the 0.7 s pause
    // that ends it. The result is held here and finished only when the window confirms the pause (audio-commit); if the
    // speaker carries on it is discarded (audio-discard). Phrase boundaries are unchanged; this is only a head start.
    const speculative=metadata?.speculative===true;
    if(speculative&&!(typeof metadata.windowId==='string'&&/^[a-f0-9-]{36}$/i.test(metadata.windowId)))throw Error('Invalid early recognition window');
    const result=await speech.transcribe(samples,speculative?{speculative:true}:{});
    if(!stillAuthorized())throw new Error('Stale recognition discarded');
    if(speculative){const now=service.clock();for(const [id,held] of speculations)if(now-held.receivedAt>15000)speculations.delete(id);if(speculations.size>=4)speculations.delete(speculations.keys().next().value);
      speculations.set(metadata.windowId,{result,sampleCount:samples.length,metadata,receivedAt,epoch,leaseEpoch,owner:event.sender.id});return {speculative:true,elapsedMs:result.elapsedMs};}
    return finishRecognition({event,result,sampleCount:samples.length,metadata,receivedAt,sameLease,stillAuthorized});
  },{withEvent:true});
  handler('audio-commit',async(event,windowId,finalMetadata)=>{
    if(!capture.owns(event.sender.id))throw new Error('This window does not own an authorized audio session');
    if(service.stopped||service.mode==='paused')throw new Error('Listening is paused');
    const held=speculations.get(windowId);speculations.delete(windowId);
    if(!held||held.owner!==event.sender.id||held.leaseEpoch!==capture.epoch||held.epoch!==service.generation)throw Error('Early recognition expired');
    const sameLease=()=>capture.epoch===held.leaseEpoch&&capture.owns(event.sender.id);
    const stillAuthorized=()=>sameLease()&&held.epoch===service.generation&&!service.stopped&&service.mode!=='paused';
    // Audio lost or clipped after the early start still counts against this phrase.
    const extra=key=>Number.isSafeInteger(finalMetadata?.[key])&&finalMetadata[key]>=0?finalMetadata[key]:1;
    const metadata={...held.metadata,speculative:undefined,endEvidence:'silence',droppedSamples:(held.metadata.droppedSamples??0)+extra('droppedSamples'),clippedSamples:(held.metadata.clippedSamples??0)+extra('clippedSamples')};
    return finishRecognition({event,result:held.result,sampleCount:held.sampleCount,metadata,receivedAt:held.receivedAt,sameLease,stillAuthorized});
  },{withEvent:true});
  handler('audio-discard',(event,windowId)=>{const held=speculations.get(windowId);if(held&&held.owner===event.sender.id)speculations.delete(windowId);return true;},{withEvent:true});
  // The rest of a phrase's processing, shared by normal and early (committed) recognition.
  async function finishRecognition({event,result,sampleCount,metadata,receivedAt,sameLease,stillAuthorized}){
    const evidence=speechEvidence(metadata,sampleCount,receivedAt,service.clock());
    const stabilized=citationStabilizer.feed({text:result.text,final:result.final,metadata,evidence,receivedAt,now:service.clock(),scope:`${event.sender.id}/${service.referenceEpoch??0}/${service.mode}/${service.maxPassageVerses}`,translation:service.translation,maxVerses:service.maxPassageVerses});
    if(stabilized.suppress){
      if(stabilized.state==='duplicate')return {...result,text:'',discarded:true,reason:'Duplicate recognition window discarded.'};
      automatic.cancel();cancelPreparation();service.invalidate();service.speechStabilization={state:stabilized.state,reason:stabilized.reason};service.notify();return evidence.stale?{...result,text:'',discarded:true,reason:'Audio evidence expired during recognition. Repeat the full reference.'}:{...result,stabilization:service.speechStabilization};
    }
    service.speechStabilization={state:stabilized.assembled?'assembled':'idle',...(stabilized.assembled?{fragmentCount:stabilized.fragmentCount,reason:'Reference assembled from adjacent speech windows. Review before showing.'}:{})};
    if(!evidence.contextUsable){service.context=null;service.queue=[];automatic.cancel();if(passageCoordinator?.review||passageCoordinator?.busy)cancelPreparation();}
    service.log('STT_WINDOW_COMPLETE','info',{sttWorkerMs:result.elapsedMs});const heard=Number.isFinite(result.heardConfidence)&&!stabilized.assembled?result.heardConfidence:null;const candidates=await service.ingestChecked(stabilized.text,{authorized:true,...(evidence.windowId?{id:evidence.windowId}:{}),sourceAgeMs:stabilized.sourceAgeMs,additionalGuard:stillAuthorized});
    if(!sameLease())throw new Error('Stale recognition discarded');
    if(heard!==null)for(const candidate of candidates)if(candidate.recognition!=='quote')candidate.heardConfidence=heard;
    if(stabilized.assembled)for(const candidate of candidates){candidate.phrase=stabilized.sourcePhrase;candidate.reference.autoEligible=false;candidate.issues.push('Assembled from adjacent speech windows; confirm the complete reference.');candidate.stabilization={fragmentCount:stabilized.fragmentCount};}
    // The finished words naming the chapter already opened early keep it; anything else cancels it (NR-020).
    if(candidates.length&&(passageCoordinator?.active||passageCoordinator?.review||passageCoordinator?.busy)&&!(candidates.length===1&&passageCoordinator.matchesEarly(candidates[0])))cancelPreparation();
    if(!evidence.timingKnown||!evidence.lossFree)for(const candidate of candidates)candidate.issues.push(!evidence.timingKnown?'Original audio timing is unavailable; review this full reference.':'Audio was dropped, clipped or its quality is unknown; review the full reference before continuing.');
    referencePreparation.consider(candidates,event);automatic.consider(candidates,{source:'local-speech',final:result.final===true,elapsedMs:result.elapsedMs,endEvidence:evidence.endEvidence,droppedSamples:metadata?.droppedSamples,endAgeMs:evidence.endAgeMs,observedAt:evidence.receivedAt});service.notify();return evidence.stale?{...result,text:'',discarded:true,reason:'Audio evidence expired during recognition. Repeat the full reference.'}:result;
    }
  // Early chapter (NR-020): in Prepare for volunteer only, unfinished speech that already names one complete reference
  // (book, chapter and verse, in the current version) opens that chapter in ProPresenter's Bible view. Preparation only:
  // it never becomes a candidate and never reaches Auto, Confirm or output. The finished words reuse or replace it.
  function startEarlyPreparation(text,ownerId){
    try{
      if(!text||!passageCoordinator?.earlyAllowed()||!referencePreparation?.enabled||!referencePreparation.owns(ownerId)||preparationOwner||passageCoordinator.busy||savedBible.busy||preparation.busy||service.busy||service.operationOwner)return;
      const {parse}=require('../core/parser.cjs');const parsed=parse(text,{defaultTranslation:service.translation,maxVerses:service.maxPassageVerses});
      if(parsed.command||parsed.references.length!==1)return;const reference=parsed.references[0];
      if(reference.valid!==true||reference.relative||reference.verse==null||reference.issues?.some(issue=>/Invalid|no-show|not supported/.test(issue)))return;
      passageCoordinator.prepareEarly(reference,reference.translation??service.translation).catch(()=>{});
    }catch{}
  }
  // Display-only preview of a still-growing window. It never reaches the stabilizer, candidates, Auto, preparation or output;
  // the one exception is the early chapter above, which is preparation only.
  handler('audio-provisional',async(event,samples)=>{
    if(!capture.owns(event.sender.id))throw new Error('This window does not own an authorized audio session');
    if(capture.purpose!=='recognition')throw Error('Input test is meter-only; recognition is disabled');
    if(service.stopped||service.mode==='paused')throw new Error('Listening is paused');const epoch=service.generation,leaseEpoch=capture.epoch;
    const result=await speech.transcribeProvisional(samples);
    if(capture.epoch!==leaseEpoch||!capture.owns(event.sender.id)||epoch!==service.generation||service.stopped||service.mode==='paused')throw new Error('Stale provisional speech discarded');
    const text=String(result.text).trim().slice(0,500);startEarlyPreparation(text,event.sender.id);
    return {text,final:false,elapsedMs:result.elapsedMs};
  },{withEvent:true});
  // FR-060 manual signed updates: verify only, never install, and only outside a service.
  handler('check-update',async()=>{
    if(capture.snapshot().active||!service.dryRun||connector.armed)throw Error('Update checks wait until the service ends: stop listening and return to dry run.');
    const keys=await loadTrustedKeys(path.join(app.getAppPath(),'legal','update-keys'));
    if(!keys.length)return {valid:false,reason:'No trusted update key is installed in this build. IFC must add its public signing key before releases can be verified.'};
    const pick=await dialog.showOpenDialog(mainWindow,{properties:['openFile'],filters:[{name:'VerseCue release',extensions:['zip']}]});if(pick.canceled||!pick.filePaths[0])return null;
    const file=pick.filePaths[0];let signed;try{const text=await fs.readFile(file+'.sig.json','utf8');if(text.length>16384)throw Error('oversized');signed=JSON.parse(text);}catch{return {valid:false,reason:'The matching .sig.json signature file was not found or could not be read next to the release.'};}
    try{return await verifyRelease(file,signed,keys,app.getVersion());}catch(error){if(error.code==='UPDATE_REJECTED')return {valid:false,reason:error.message};throw error;}
  });  handler('export-settings',async()=>{const r=await dialog.showSaveDialog(mainWindow,{defaultPath:'VerseCue-settings.json'});if(!r.canceled){const safe={...settings,executable:'',model:'',audioDevice:''};await fs.writeFile(r.filePath,JSON.stringify(safe,null,2));return true;}return false;});
  handler('import-settings',async()=>{const r=await dialog.showOpenDialog(mainWindow,{properties:['openFile'],filters:[{name:'JSON',extensions:['json']}]});if(r.canceled)return null;const bytes=await fs.readFile(r.filePaths[0],'utf8');if(bytes.length>16384)throw new Error('Settings file too large');const incoming=store.validateSettings(JSON.parse(bytes));incoming.executable='';incoming.startMode=settings.startMode;incoming.model='';incoming.audioDevice='';return changeConfiguration(async()=>{if(speech.busy)throw new Error('Stop recognition before import');settings=await store.save(settingsFile,incoming);connector.configure(settings.host,settings.port);speech.configure('','',settings.speechMode,settings.speechAcceleration);service.configure({translation:settings.translation,dryRun:true,duplicateCooldownSeconds:settings.duplicateCooldownSeconds,maxPassageVerses:settings.maxPassageVerses});applySessionPreferences();return settings;});});
  handler('export-diagnostics',async()=>{const preview={schemaVersion:1,appVersion:app.getVersion(),referenceMetadata:referenceMetadataVersions(),platform:process.platform,p0:'PENDING',events:service.events,capabilities:service.snapshot().capabilities};const r=await dialog.showMessageBox(mainWindow,{type:'info',buttons:['Cancel','Save redacted diagnostics'],defaultId:0,message:`Export ${preview.events.length} event codes and times, app/platform and reference dictionary/versification versions, and capability flags. No references, transcripts, audio, paths or addresses are included.`});if(r.response!==1)return false;const dest=await dialog.showSaveDialog(mainWindow,{defaultPath:'VerseCue-diagnostics.json'});if(!dest.canceled)await fs.writeFile(dest.filePath,JSON.stringify(preview,null,2));return !dest.canceled;});
  // Mac: one read-only inspection of ProPresenter's accessibility tree, saved where the operator chooses, to verify the helper's element names.
  handler('mac-inspect',async()=>{if(process.platform!=='darwin'||!macHelper)throw Error('The Mac inspection runs only in the Mac version of VerseCue');try{await fs.access(macHelper);}catch{throw Error('The Mac Bible helper is not part of this copy of VerseCue');}
    const output=await new Promise((resolve,reject)=>{const child=spawn(macHelper,[],{stdio:['pipe','pipe','ignore'],shell:false});let out='',size=0;const timer=setTimeout(()=>child.kill(),20000);child.stdout.on('data',b=>{size+=b.length;if(size<8e6)out+=b;});child.once('error',()=>{clearTimeout(timer);reject(Error('The Mac Bible helper could not start'));});child.once('close',()=>{clearTimeout(timer);resolve(out);});child.stdin.end(JSON.stringify({operation:'inspect'})+String.fromCharCode(10));});
    let data;try{data=JSON.parse(output);}catch{throw Error('The Mac inspection did not return a readable result');}
    if(!data.ok)throw Error(data.code==='ACCESSIBILITY_PERMISSION_REQUIRED'?'macOS needs to allow VerseCue to read other apps: System Settings > Privacy & Security > Accessibility > turn on VerseCue. Then try again.':data.code==='ONE_PROPRESENTER_INSTANCE_REQUIRED'?'Open ProPresenter (one copy) and its Bible view, then try again.':'The inspection stopped: '+data.code);
    const r=await dialog.showSaveDialog(mainWindow,{defaultPath:'VerseCue-ProPresenter-inspection.json'});if(r.canceled)return {saved:false,fields:data.referenceFields};await fs.writeFile(r.filePath,JSON.stringify(data,null,1));return {saved:true,fields:data.referenceFields,nodes:data.nodes.length};});
  handler('compact',()=>{if(compactWindow)compactWindow.focus();else compactWindow=createWindow(true);});
  healthTimer=setInterval(async()=>{
    if(!connector.version||healthBusy)return;healthBusy=true;
    const previous=connector.status.state,version=connector.version.host_description,targetGeneration=connector.generation;
    // A ProPresenter on the same busy computer can answer one check late. One or two late answers show
    // "slow to respond" and block sends (connector.send needs "connected") without ending the session.
    // Failing continuously for 15 seconds (and at least three checks) is a lost link, handled as before. Sends stay blocked meanwhile.
    try{
      const result=await connector.probe();
      if(targetGeneration!==connector.generation)return;
      healthFailures=0;healthFailingSince=0;
      if(result.host_description!==version){connector.version=result;connector.status={state:'connected',version:result.host_description};cancelAudio();cancelPreparation();connector.arm(false);connector.mappings.clear();service.setMode('paused');service.log('TARGET_VERSION_CHANGED','warning');}
      else if(previous==='offline'){connector.status={state:'connected',version};cancelAudio();cancelPreparation();connector.arm(false);service.setMode('paused');service.log('LINK_RECOVERED_REARM_REQUIRED','warning');}
      else{connector.status={state:'connected',version};if(previous==='degraded')service.log('LINK_SLOW_RECOVERED');else if(await passageCoordinator.checkOwnership()){reviewOwnerId=null;cancelAudio();}}
    }catch{
      if(targetGeneration!==connector.generation||previous==='offline')return;
      healthFailures++;if(!healthFailingSince)healthFailingSince=Date.now();
      if(healthFailures<3||Date.now()-healthFailingSince<15000){if(previous!=='degraded')service.log('LINK_SLOW','warning');connector.status={state:'degraded',version};automatic.cancel();}
      else{connector.status={state:'offline'};cancelAudio();connector.arm(false);service.setMode('paused');service.log('LINK_LOST','warning');}
    }finally{healthBusy=false;service.notify();}
  },2000);
  // Every engine change warms the graphics card up in the background; recognition uses the processor until it is ready.
  // Automated test runs (VERSECUE_AUTOMATION=1) turn off the open-and-connect conveniences: no auto-connect,
  // no auto-listen and no graphics-card warm-up, so scenarios control capture, targets and timing themselves.
  const automation=process.env.VERSECUE_AUTOMATION==='1';service.automation=automation;
  const configureSpeech=speech.configure.bind(speech);speech.configure=(...args)=>{configureSpeech(...args);speech.gpuModel=bundledGpuModel();service.speechGpu=speech.gpuState;service.speechEngine=speechEngineSummary();if(!automation||process.env.VERSECUE_TEST_WARMUP==='1')setImmediate(()=>speech.warmUp().then(r=>{service.speechGpu=speech.gpuState;service.speechGpuDevice=speech.gpuDevice??null;service.speechEngine=speechEngineSummary();if(r.state==='ready')service.log('SPEECH_GPU_READY','info');else if(r.state==='unavailable')service.log('SPEECH_GPU_UNAVAILABLE','info');service.notify();}).catch(()=>{}));};
  speech.configure(settings.executable,settings.model,settings.speechMode,settings.speechAcceleration);
  // Connect to the saved ProPresenter automatically: a read-only /version check every 3 s until it answers.
  // Once connected the health check above takes over (slow/lost handling unchanged). Never arms output.
  let autoConnectBusy=false;
  const autoConnect=async()=>{if(automation||autoConnectBusy||connector.version||settings.autoConnect===false||!settings.host||service.stopped)return;autoConnectBusy=true;const generation=connector.generation;try{await connector.test();if(generation===connector.generation){service.log('AUTO_CONNECTED','info');service.notify();}}catch{}finally{autoConnectBusy=false;}};
  setInterval(autoConnect,3000);setTimeout(autoConnect,300);
  // New version notice: at most every 12 hours, never while listening, never downloads. Tests may point it at a local
  // server only (VERSECUE_TEST_UPDATE_URL on 127.0.0.1); otherwise automated runs make no request.
  const updateNotice={latest:null,checkedAt:null,code:null,busy:null,dismissed:null};
  const testUpdateUrl=automation&&/^http:\/\/127\.0\.0\.1:\d{2,5}\/[\w./?=-]*$/.test(process.env.VERSECUE_TEST_UPDATE_URL??'')?process.env.VERSECUE_TEST_UPDATE_URL:null;
  // The app's own session blocks every network request. The notice uses a separate in-memory session (no cookies kept)
  // that allows exactly one address: the release list.
  const updateSession=session.fromPartition('versecue-update-notice',{cache:false}),updateUrl=testUpdateUrl??RELEASES_API;
  updateSession.webRequest.onBeforeRequest((details,callback)=>callback({cancel:details.url!==updateUrl}));
  const updateNoticeView=()=>{const latest=updateNotice.latest,hidden=!latest||latest.version===settings.dismissedUpdateVersion||latest.version===updateNotice.dismissed;return {enabled:settings.updateNotice!==false,available:hidden?null:{version:latest.version},checkedAt:updateNotice.checkedAt,problem:updateNotice.code};};
  const runUpdateCheck=async(force=false)=>{
    if(automation&&!testUpdateUrl)return updateNoticeView();
    if(!force&&(settings.updateNotice===false||capture.snapshot().active||(updateNotice.checkedAt&&Date.now()-updateNotice.checkedAt<12*3600000)))return updateNoticeView();
    updateNotice.busy??=checkForNewRelease({fetch:(url,options)=>updateSession.fetch(url,options),current:app.getVersion(),url:updateUrl}).then(r=>{updateNotice.checkedAt=Date.now();updateNotice.code=r.ok?null:r.code;if(r.ok)updateNotice.latest=r.newer;service.log(r.ok?(r.newer?'UPDATE_AVAILABLE':'UPDATE_CURRENT'):'UPDATE_CHECK_UNAVAILABLE','info');service.notify();}).finally(()=>{updateNotice.busy=null;});
    await updateNotice.busy;return updateNoticeView();
  };
  setTimeout(()=>runUpdateCheck().catch(()=>{}),testUpdateUrl?500:20000);setInterval(()=>runUpdateCheck().catch(()=>{}),15*60000);
  handler('update-notice',()=>updateNoticeView());
  handler('update-notice-check',()=>{if(capture.snapshot().active)throw Error('Checking for a new version waits until you stop listening.');return runUpdateCheck(true);});
  handler('update-notice-open',async()=>{const latest=updateNotice.latest;if(!latest)return false;await shell.openExternal(latest.url);return true;});
  handler('update-notice-dismiss',async()=>{const latest=updateNotice.latest;if(!latest)return updateNoticeView();updateNotice.dismissed=latest.version;try{settings=await store.save(settingsFile,{...settings,dismissedUpdateVersion:latest.version});}catch{}return updateNoticeView();});
  mainWindow=createWindow();
}
if(!app.requestSingleInstanceLock())app.quit();else{
  app.on('second-instance',()=>{if(mainWindow){if(mainWindow.isMinimized())mainWindow.restore();mainWindow.focus();}});
  app.whenReady().then(bootstrap).catch(()=>{dialog.showErrorBox('VerseCue startup','Unable to initialize safe local settings. Check file access and restart.');app.quit();});
  app.on('window-all-closed',()=>app.quit());app.on('before-quit',()=>{clearInterval(healthTimer);cancelAudio();cancelPreparation();preparation?.dispose();privateApi.stop().catch(()=>{});});
  app.on('web-contents-created',(_event,contents)=>contents.on('will-attach-webview',event=>event.preventDefault()));
}
