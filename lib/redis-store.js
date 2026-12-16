const INDEX_KEY='rasd1:schools:index';

function config(){
 const url=process.env.UPSTASH_REDIS_REST_URL||process.env.KV_REST_API_URL;
 const token=process.env.UPSTASH_REDIS_REST_TOKEN||process.env.KV_REST_API_TOKEN;
 if(!url||!token){
  const error=new Error('Upstash Redis environment variables are not configured');
  error.code='UPSTASH_CONFIG';
  throw error;
 }
 return{url:url.replace(/\/+$/,''),token};
}

async function request(path,body){
 const settings=config();
 const response=await fetch(settings.url+path,{
  method:'POST',
  headers:{Authorization:'Bearer '+settings.token,'Content-Type':'application/json'},
  body:JSON.stringify(body)
 });
 let payload;
 try{payload=await response.json()}catch(e){throw new Error('Invalid response from Upstash Redis')}
 if(!response.ok||payload?.error)throw new Error('Upstash Redis request failed');
 return payload;
}

async function command(parts){
 const payload=await request('',parts);
 return payload.result;
}

async function pipeline(commands){
 const payload=await request('/pipeline',commands);
 if(!Array.isArray(payload))throw new Error('Invalid pipeline response from Upstash Redis');
 return payload.map(item=>{
  if(item?.error)throw new Error('Upstash Redis command failed');
  return item?.result;
 });
}

const schoolKey=id=>'rasd1:school:'+encodeURIComponent(id);

module.exports={INDEX_KEY,command,pipeline,schoolKey};
