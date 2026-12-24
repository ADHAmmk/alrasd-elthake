const http=require('http');
const fs=require('fs');
const path=require('path');
const{
 createFileStore,schoolId,submitRequest,requestStatus,createSchoolAccess,createAdminAccess,authorizeSchoolAccess,reviewRequest,listAdminData,authorizeAdmin
}=require('./lib/school-code-service');
const{startWalletPayment,processWebhook}=require('./lib/paymob-service');

const port=Number(process.env.PORT||3000);
const root=__dirname;
const dataDir=path.join(root,'data');
const schoolsFile=path.join(dataDir,'schools.json');
const schoolCodeStore=createFileStore(path.join(dataDir,'school-code-ledger.json'));
fs.mkdirSync(dataDir,{recursive:true});
if(!fs.existsSync(schoolsFile))fs.writeFileSync(schoolsFile,'{}','utf8');

function readSchools(){
 try{return JSON.parse(fs.readFileSync(schoolsFile,'utf8')||'{}')}catch(e){return {}}
}
function writeSchools(data){
 fs.writeFileSync(schoolsFile,JSON.stringify(data,null,2),'utf8');
}
function send(res,status,data,contentType='application/json; charset=utf-8'){
 res.writeHead(status,{'Content-Type':contentType,'Cache-Control':'no-store','Access-Control-Allow-Origin':'*'});
 res.end(typeof data==='string'?data:JSON.stringify(data));
}
function safePath(urlPath){
 const decoded=decodeURIComponent(urlPath.split('?')[0]);
 const full=path.resolve(root,'.'+decoded);
 const privateData=path.join(root,'data');
 return full.startsWith(root)&&full!==privateData&&!full.startsWith(privateData+path.sep)?full:null;
}
function readJson(req){
 return new Promise((resolve,reject)=>{
  let body='',size=0,tooLarge=false;
  req.on('data',chunk=>{
   size+=chunk.length;
   if(size>65536){tooLarge=true;return}
   body+=chunk;
  });
  req.on('end',()=>{
   if(tooLarge){reject(Object.assign(new Error('Request too large'),{status:413}));return}
   try{resolve(JSON.parse(body||'{}'))}catch(e){reject(Object.assign(new Error('Invalid JSON'),{status:400}))}
  });
  req.on('error',reject);
 });
}

const server=http.createServer(async(req,res)=>{
 const url=new URL(req.url,'http://localhost');
 const p=url.pathname;

 if(req.method==='OPTIONS'){
  res.writeHead(204,{'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,PUT,POST,OPTIONS'});
  res.end();return;
 }

 if(p==='/'||p===''){
  const file=path.join(root,'index.html');
  res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});
  fs.createReadStream(file).on('error',()=>send(res,404,'Not found','text/plain')).pipe(res);return;
 }

 if(p==='/api/school-code-requests'){
  if(req.method!=='POST'){send(res,405,{error:'Method not allowed'});return}
  try{send(res,201,await submitRequest(schoolCodeStore,await readJson(req)))}
  catch(error){if(!error.status)console.error('Unable to create school code request:',error.message);send(res,error.status||500,{error:error.status?error.message:'تعذر إرسال طلب الكود الآن.'})}
  return;
 }
 if(p==='/api/school-code-payments'){
  if(req.method!=='POST'){send(res,405,{error:'Method not allowed'});return}
  try{
   const ip=String(req.headers['x-forwarded-for']||req.socket.remoteAddress||'unknown').split(',')[0].trim();
   send(res,201,await startWalletPayment(schoolCodeStore,await readJson(req),process.env,fetch,ip));
  }
  catch(error){
   if(error.status){send(res,error.status,{error:error.message});return}
   console.error('Unable to initiate Paymob wallet payment:',error.code||error.message);
   const unavailable=error.code==='PAYMOB_CONFIG'||error.code==='UPSTASH_CONFIG';
   send(res,unavailable?503:502,{error:unavailable?'بوابة الدفع غير مهيأة على الخادم.':'تعذر بدء الدفع الآن. حاول مرة أخرى بعد قليل.'});
  }
  return;
 }
 if(p==='/api/paymob-webhook'){
  if(req.method!=='POST'){send(res,405,{error:'Method not allowed'});return}
  try{
   const body=await readJson(req);
   if(!body||typeof body!=='object'||Array.isArray(body)){send(res,400,{error:'Invalid JSON'});return}
   send(res,200,await processWebhook(schoolCodeStore,{...body,hmac:url.searchParams.get('hmac')||body.hmac}));
  }
  catch(error){
   if(error.status){send(res,error.status,{error:error.message});return}
   console.error('Unable to process Paymob webhook:',error.code||error.message);
   send(res,error.code==='PAYMOB_CONFIG'||error.code==='UPSTASH_CONFIG'?503:500,{error:'تعذر معالجة إشعار الدفع.'});
  }
  return;
 }
 if(p==='/api/school-code-status'){
  if(req.method!=='GET'){send(res,405,{error:'Method not allowed'});return}
  const token=String(req.headers.authorization||'').match(/^Bearer ([a-f0-9]{64})$/i)?.[1];
  if(!token){send(res,401,{error:'رابط متابعة غير صالح.'});return}
  try{send(res,200,await requestStatus(schoolCodeStore,token))}
  catch(error){if(!error.status)console.error('Unable to load school code request status:',error.message);send(res,error.status||500,{error:error.status?error.message:'تعذر الاستعلام عن الطلب.'})}
  return;
 }
 if(p==='/api/school-access'){
  if(req.method!=='POST'){send(res,405,{error:'Method not allowed'});return}
  try{send(res,200,await createSchoolAccess(schoolCodeStore,await readJson(req),req.socket.remoteAddress))}
  catch(error){if(!error.status)console.error('Unable to verify school access:',error.message);send(res,error.status||500,{error:error.status?error.message:'تعذر التحقق من كود المدرسة الآن.'})}
  return;
 }
 if(p==='/api/admin-access'){
  if(req.method!=='POST'){send(res,405,{error:'Method not allowed'});return}
  try{
   const ip=String(req.headers['x-forwarded-for']||req.socket.remoteAddress||'unknown').split(',')[0].trim();
   send(res,200,await createAdminAccess(schoolCodeStore,(await readJson(req)).password,ip,process.env.SCHOOL_CODES_PASSWORD));
  }catch(error){if(!error.status)console.error('Unable to verify administrator access:',error.message);send(res,error.status||500,{error:error.status?error.message:'تعذر التحقق من دخول المسؤول الآن.'})}
  return;
 }
 if(p==='/api/school-codes'){
  if(req.method!=='POST'){send(res,405,{error:'Method not allowed'});return}
  try{
   const body=await readJson(req),forwarded=String(req.headers['x-forwarded-for']||req.socket.remoteAddress||'unknown').split(',')[0].trim();
   await authorizeAdmin(schoolCodeStore,body.password,forwarded,process.env.SCHOOL_CODES_PASSWORD);
   const level=body.level==null?null:String(body.level);
   if(level&&!['إعدادي','ثانوي','ابتدائي'].includes(level)){send(res,400,{error:'المرحلة التعليمية غير صحيحة.'});return}
   if(body.action==='list'){send(res,200,await listAdminData(schoolCodeStore,level));return}
   if(!['approve','reject'].includes(body.action)||typeof body.requestId!=='string'||!/^[a-f0-9]{32}$/.test(body.requestId)){send(res,400,{error:'طلب غير صالح.'});return}
   const request=await reviewRequest(schoolCodeStore,body.requestId,body.action);
   send(res,200,{status:request.status,code:request.code||null});
  }catch(error){if(!error.status)console.error('Unable to access school codes:',error.message);send(res,error.status||500,{error:error.status?error.message:'تعذر تحميل بيانات الأكواد.'})}
  return;
 }

 if(p==='/api/voice-command'){
  const handler=require('./api/voice-command');
  try{
   req.body=await readJson(req);
   const adapter={setHeader:(k,v)=>res.setHeader(k,v),status(code){this.code=code;return this},json(data){send(res,this.code||200,data)}};
   await handler(req,adapter);
  }catch(error){if(!res.headersSent)send(res,error.status||500,{error:'تعذر معالجة الأمر الصوتي.'})}
  return;
 }

 if(p==='/'+'api/schools'&&req.method==='GET'){
  const level=url.searchParams.get('level');
  if(level&&!['إعدادي','ثانوي','ابتدائي'].includes(level)){send(res,400,{error:'المرحلة التعليمية غير صحيحة.'});return}
  const schools=readSchools();
  const list=Object.entries(schools).map(([id,data])=>({id,...(data.school||{})})).filter(school=>!level||school.level===level);
  send(res,200,list);return;
 }

 if(p.startsWith('/api/school/')){
  const id=decodeURIComponent(p.slice('/api/school/'.length));
  if(req.method==='GET'||req.method==='PUT'){
   const token=String(req.headers.authorization||'').match(/^Bearer ([a-f0-9]{64})$/i)?.[1];
   try{await authorizeSchoolAccess(schoolCodeStore,token,id)}
   catch(error){if(!error.status)console.error('Unable to authorize school access:',error.message);send(res,error.status||500,{error:error.status?error.message:'تعذر التحقق من صلاحية المدرسة.'});return}
  }
  const schools=readSchools();
  if(req.method==='GET'){
   send(res,schools[id]?200:404,schools[id]||{error:'School not found'});return;
  }
  if(req.method==='PUT'){
   let body='';req.on('data',chunk=>body+=chunk);
   req.on('end',()=>{
    try{
     const data=JSON.parse(body);
     if(!data||typeof data!=='object'||!data.school||typeof data.school!=='object'){send(res,400,{error:'Invalid school data'});return}
     if(schoolId(data.school)!==id){send(res,403,{error:'Access token is not valid for this school'});return}
     data.school={...(data.school||{}),...{dir:data.school?.dir||'',adm:data.school?.adm||'',sch:data.school?.sch||'',head:data.school?.head||''}};
     const next=readSchools();next[id]=data;writeSchools(next);
     send(res,200,{ok:true,id});
    }catch(e){send(res,400,{error:'Invalid JSON'})}
   });return;
  }
 }

 if(p.startsWith('/api/')){
  send(res,404,{error:'API route not found'});return;
 }

 const file=safePath(p);
 if(!file){send(res,403,'Forbidden','text/plain');return}
 fs.stat(file,(err,st)=>{
  if(err||st.isDirectory()){send(res,404,'Not found','text/plain');return}
  const ext=path.extname(file).toLowerCase();
  const types={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.json':'application/json','.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.svg':'image/svg+xml'};
  res.writeHead(200,{'Content-Type':types[ext]||'application/octet-stream','Cache-Control':'no-store'});
  fs.createReadStream(file).pipe(res);
 });
});

server.listen(port,'0.0.0.0',()=>{
 console.log(`برنامج الرصد يعمل على http://localhost:${port}`);
});
