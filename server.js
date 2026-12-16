const http=require('http');
const fs=require('fs');
const path=require('path');

const port=Number(process.env.PORT||3000);
const root=__dirname;
const dataDir=path.join(root,'data');
const schoolsFile=path.join(dataDir,'schools.json');
fs.mkdirSync(dataDir,{recursive:true});
if(!fs.existsSync(schoolsFile))fs.writeFileSync(schoolsFile,'{}','utf8');

function readSchools(){
 try{return JSON.parse(fs.readFileSync(schoolsFile,'utf8')||'{}')}catch(e){return {}}
}
function writeSchools(data){
 fs.writeFileSync(schoolsFile,JSON.stringify(data,null,2),'utf8');
}
function send(res,status,data,contentType='application/json'){
 res.writeHead(status,{'Content-Type':contentType,'Cache-Control':'no-store','Access-Control-Allow-Origin':'*'});
 res.end(typeof data==='string'?data:JSON.stringify(data));
}
function safePath(urlPath){
 const decoded=decodeURIComponent(urlPath.split('?')[0]);
 const full=path.resolve(root,'.'+decoded);
 return full.startsWith(root)?full:null;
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

 if(p==='/'+'api/schools'&&req.method==='GET'){
  const schools=readSchools();
  const list=Object.entries(schools).map(([id,data])=>({id,...(data.school||{})}));
  send(res,200,list);return;
 }

 if(p.startsWith('/api/school/')){
  const id=decodeURIComponent(p.slice('/api/school/'.length));
  const schools=readSchools();
  if(req.method==='GET'){
   send(res,schools[id]?200:404,schools[id]||{error:'School not found'});return;
  }
  if(req.method==='PUT'){
   let body='';req.on('data',chunk=>body+=chunk);
   req.on('end',()=>{
    try{
     const data=JSON.parse(body);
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
