const crypto=require('crypto');
const fs=require('fs');
const path=require('path');
const {INDEX_KEY,schoolKey,command,pipeline}=require('./redis-store');

const PREFIX='rasd1:school-codes:';
const SUBSCRIPTION_AMOUNT_CENTS=5000;
const ACCESS_TOKEN_TTL=60*60*24*30;
const PAYMENT_RECORD_TTL=60*60*24*365;
const PAYMENT_REQUEST_TTL=60*60*24*365;
const PAYMOB_PAYMENT_WINDOW_MS=30*60*1000;
const SADAT={
 dir:'الدقهلية',
 adm:'إدارة السنبلاوين التعليمية',
 sch:'مدرسة السادات الثانوية للبنين'
};
const schoolId=school=>{
 const base=[school.dir,school.adm,school.sch]
  .map(value=>String(value||'').trim().toLowerCase().replace(/\s+/g,'_'))
  .filter(Boolean).join('__');
 const level=String(school.level||'ثانوي').trim();
 return level==='ثانوي'?base:base+'__'+(level==='إعدادي'?'اعدادي':'ابتدائي');
};
const SADAT_ID=schoolId(SADAT);
const key=(name,value)=>PREFIX+name+(value===undefined?'':':'+value);
const hash=value=>crypto.createHash('sha256').update(value).digest('hex');
const clean=value=>String(value||'').trim();

function validateSchoolDetails(school){
 if(!school||typeof school!=='object'||Array.isArray(school))throw Object.assign(new Error('أكمل بيانات المدرسة أولاً.'),{status:400});
 const details={};
 for(const field of ['dir','adm','sch','level','head']){
  details[field]=clean(school[field]);
  if(!details[field]||details[field].length>160)throw Object.assign(new Error('بيانات المدرسة غير مكتملة أو طويلة.'),{status:400});
 }
 if(!['ابتدائي','إعدادي','ثانوي'].includes(details.level))throw Object.assign(new Error('المرحلة التعليمية غير صحيحة.'),{status:400});
 return details;
}

function validateSubmission(body){
 const details=validateSchoolDetails(body?.school);
 const reference=clean(body.reference);
 if(!/^[A-Za-z0-9_-]{4,80}$/.test(reference))throw Object.assign(new Error('اكتب رقم العملية كما يظهر في إيصال التحويل.'),{status:400});
 return{school:details,schoolId:schoolId(details),reference};
}

function createRedisStore(){
 return{
  async get(name){const value=await command(['GET',name]);if(value===null||value===undefined)return null;try{return JSON.parse(value)}catch(e){return value}},
  async set(name,value,ttl){const args=['SET',name,JSON.stringify(value)];if(ttl)args.push('EX',String(ttl));await command(args)},
  async setIfAbsent(name,value,ttl){const args=['SET',name,JSON.stringify(value),'NX'];if(ttl)args.push('EX',String(ttl));return(await command(args))==='OK'},
  async delete(name){await command(['DEL',name])},
  async increment(name,ttl){
   if(!ttl)return Number(await command(['INCR',name]));
   const script="local count=redis.call('INCR',KEYS[1]); if count==1 then redis.call('EXPIRE',KEYS[1],ARGV[1]); end; return count";
   return Number(await command(['EVAL',script,'1',name,String(ttl)]));
  },
  async addMember(name,value){await command(['SADD',name,String(value)])},
  async removeMember(name,value){await command(['SREM',name,String(value)])},
  async members(name){return(await command(['SMEMBERS',name]))||[]},
  async getMany(names){if(!names.length)return[];return pipeline(names.map(name=>['GET',name])).then(values=>values.map(value=>{if(value===null||value===undefined)return null;try{return JSON.parse(value)}catch(e){return value}}))}
 };
}

function createFileStore(file){
 const read=()=>{try{return JSON.parse(fs.readFileSync(file,'utf8'))||{}}catch(e){if(e.code==='ENOENT')return{};throw e}};
 const write=data=>{
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const temp=file+'.tmp';
  fs.writeFileSync(temp,JSON.stringify(data,null,2),'utf8');
  fs.renameSync(temp,file);
 };
 return{
  async get(name){return read()[name]??null},
  async set(name,value){const data=read();data[name]=value;write(data)},
  async setIfAbsent(name,value){const data=read();if(Object.prototype.hasOwnProperty.call(data,name))return false;data[name]=value;write(data);return true},
  async delete(name){const data=read();delete data[name];write(data)},
  async increment(name,ttl){
   const data=read(),now=Date.now(),current=data[name];
   const active=ttl&&current&&typeof current==='object'&&current.resetAt>now;
   const count=active?Number(current.count)+1:(Number(current)||0)+1;
   data[name]=ttl?{count,resetAt:active?current.resetAt:now+ttl*1000}:count;
   write(data);return count;
  },
  async addMember(name,value){const data=read(),members=new Set(data[name]||[]);members.add(String(value));data[name]=[...members];write(data)},
  async removeMember(name,value){const data=read();data[name]=(data[name]||[]).filter(item=>item!==String(value));write(data)},
  async members(name){return read()[name]||[]},
  async getMany(names){const data=read();return names.map(name=>data[name]??null)}
 };
}

async function submitRequest(store,body){
 const{school,schoolId:id,reference}=validateSubmission(body);
 const assigned=await store.get(key('by-school',hash(id)));
 if(assigned&&(await store.get(key('code',assigned)))?.active!==false)throw Object.assign(new Error('هذه المدرسة لديها كود بالفعل. أدخل كود المدرسة بدل الدفع مرة أخرى.'),{status:409});
 const paymobLock=await store.get(key('paymob-school',hash(id)));
 if(paymobLock?.expiresAt>Date.now())throw Object.assign(new Error('هناك محاولة دفع إلكترونية نشطة لهذه المدرسة بالفعل.'),{status:409});
 const pendingIds=await store.members(key('pending'));
 const pendingRequests=await store.getMany(pendingIds.map(requestId=>key('request',requestId)));
 if(pendingRequests.some(item=>item?.source==='manual-vodafone-cash'&&item.schoolId===id&&item.status==='pending'))throw Object.assign(new Error('يوجد طلب تحويل يدوي لهذه المدرسة قيد المراجعة بالفعل.'),{status:409});
 const referenceKey=key('reference',hash(reference.toLowerCase()));
 const requestId=crypto.randomBytes(16).toString('hex');
 const token=crypto.randomBytes(32).toString('hex');
 const request={id:requestId,source:'manual-vodafone-cash',schoolId:id,school,reference,amountCents:SUBSCRIPTION_AMOUNT_CENTS,currency:'EGP',createdAt:new Date().toISOString(),status:'pending'};
 if(!await store.setIfAbsent(referenceKey,requestId))throw Object.assign(new Error('رقم العملية مستخدم في طلب سابق.'),{status:409});
 try{
  request.code=await reserveCode(store,request);
  await store.set(key('request',requestId),request,60*60*24*365);
  await store.set(key('token',hash(token)),requestId,60*60*24*365);
  await store.addMember(key('requests'),requestId);
  await store.addMember(key('pending'),requestId);
 }catch(error){await store.delete(referenceKey);throw error}
 return{token,status:'pending'};
}

async function registerSchool(store,body){
 const school=validateSchoolDetails(body?.school),id=schoolId(school);
 const request={school,schoolId:id};
 const code=await reserveCode(store,request);
 await store.set(key('registered-school',hash(id)),{school,schoolId:id,registeredAt:new Date().toISOString()});
 await store.addMember(key('registered-schools'),hash(id));
 return{schoolId:id,registered:true};
}

async function listRegisteredSchools(store,level){
 const ids=await store.members(key('registered-schools'));
 const records=await store.getMany(ids.map(id=>key('registered-school',id)));
 return records.filter(Boolean)
  .filter(record=>!level||record.school?.level===level)
  .map(record=>({id:record.schoolId,dir:record.school.dir,adm:record.school.adm,sch:record.school.sch,level:record.school.level}));
}

async function activateSchoolCode(store,id){
 if(typeof id!=='string'||!id||id.length>512)throw Object.assign(new Error('المدرسة غير محددة.'),{status:400});
 const code=await store.get(key('by-school',hash(id)));
 if(!code)throw Object.assign(new Error('لا يوجد كود مخصص لهذه المدرسة بعد.'),{status:404});
 const record=await store.get(key('code',code));
 if(!record||record.schoolId!==id)throw Object.assign(new Error('بيانات كود المدرسة غير متطابقة.'),{status:409});
 if(record.active!==true||record.suspended===true){record.active=true;record.suspended=false;record.activatedAt=new Date().toISOString();await store.set(key('code',code),record,PAYMENT_RECORD_TTL);}
 return{code,school:record.school,active:true,suspended:false};
}


async function setSchoolCodeSuspended(store,id,suspended){
 if(typeof id!=='string'||!id||id.length>512)throw Object.assign(new Error('المدرسة غير محددة.'),{status:400});
 const code=await store.get(key('by-school',hash(id)));
 if(!code)throw Object.assign(new Error('لا يوجد كود مخصص لهذه المدرسة.'),{status:404});
 const record=await store.get(key('code',code));
 if(!record||record.schoolId!==id)throw Object.assign(new Error('بيانات كود المدرسة غير متطابقة.'),{status:409});
 record.suspended=!!suspended;
 if(suspended)record.suspendedAt=new Date().toISOString();
 else {record.active=true;record.activatedAt=new Date().toISOString();delete record.suspendedAt;}
 await store.set(key('code',code),record,PAYMENT_RECORD_TTL);
 return{code,active:record.active===true&&!record.suspended,suspended:record.suspended};
}

async function updateRegisteredSchool(store,oldId,body){
 if(typeof oldId!=='string'||!oldId||oldId.length>512)throw Object.assign(new Error('المدرسة غير محددة.'),{status:400});
 const school=validateSchoolDetails(body?.school),newId=schoolId(school);
 const assigned=await store.get(key('by-school',hash(oldId)));
 if(!assigned)throw Object.assign(new Error('لم يتم العثور على كود المدرسة.'),{status:404});
 const collision=await store.get(key('by-school',hash(newId)));
 if(newId!==oldId&&collision)throw Object.assign(new Error('توجد مدرسة أخرى بنفس البيانات الأساسية.'),{status:409});
 const codeRecord=await store.get(key('code',assigned));
 if(!codeRecord||codeRecord.schoolId!==oldId)throw Object.assign(new Error('سجل كود المدرسة غير متطابق.'),{status:409});
 const oldSchoolKey=schoolKey(oldId),newSchoolKey=schoolKey(newId);
 const raw=await command(['GET',oldSchoolKey]);
 let saved={school};
 if(raw){try{saved=typeof raw==='string'?JSON.parse(raw):raw}catch(e){saved={school}}}
 saved.school=school;
 codeRecord.school=school;codeRecord.schoolId=newId;
 const registered={school,schoolId:newId,registeredAt:new Date().toISOString()};
 const ops=[['SET',key('code',assigned),JSON.stringify(codeRecord)],['SET',key('by-school',hash(newId)),JSON.stringify(assigned)],['SET',key('registered-school',hash(newId)),JSON.stringify(registered)],['SADD',key('registered-schools'),hash(newId)],['SET',newSchoolKey,JSON.stringify(saved)],['SADD',INDEX_KEY,newId]];
 if(newId!==oldId)ops.push(['DEL',key('by-school',hash(oldId))],['DEL',key('registered-school',hash(oldId))],['SREM',key('registered-schools'),hash(oldId)],['DEL',oldSchoolKey],['SREM',INDEX_KEY,oldId]);
 await pipeline(ops);
 return{schoolId:newId,school,code:assigned};
}

async function deleteRegisteredSchool(store,id){
 if(typeof id!=='string'||!id||id.length>512)throw Object.assign(new Error('المدرسة غير محددة.'),{status:400});
 const assigned=await store.get(key('by-school',hash(id)));
 const tokenHashes=await store.members(key('school-access-tokens',hash(id)));
 const ops=tokenHashes.map(tokenHash=>['DEL',key('access',tokenHash)]);
 ops.push(['DEL',key('school-access-tokens',hash(id))],['DEL',schoolKey(id)],['SREM',INDEX_KEY,id],['DEL',key('registered-school',hash(id))],['SREM',key('registered-schools'),hash(id)],['DEL',key('by-school',hash(id))]);
 if(assigned){ops.push(['DEL',key('code',assigned)],['SREM',key('codes'),assigned]);}
 await pipeline(ops);
 return{deleted:true,schoolId:id};
}

async function createPaymobRequest(store,body){
 const school=validateSchoolDetails(body?.school),id=schoolId(school);
 const assigned=await store.get(key('by-school',hash(id)));
 if(assigned&&(await store.get(key('code',assigned)))?.active!==false)throw Object.assign(new Error('هذه المدرسة لديها كود بالفعل. أدخل كود المدرسة بدل الدفع مرة أخرى.'),{status:409});
 const pendingIds=await store.members(key('pending'));
 const pendingRequests=await store.getMany(pendingIds.map(requestId=>key('request',requestId)));
 if(pendingRequests.some(request=>request?.source==='manual-vodafone-cash'&&request.schoolId===id&&request.status==='pending'))throw Object.assign(new Error('يوجد طلب تحويل يدوي قيد المراجعة لهذه المدرسة.'),{status:409});
 const lockKey=key('paymob-school',hash(id)),now=Date.now(),existing=await store.get(lockKey);
 if(existing?.expiresAt>now)throw Object.assign(new Error('هناك محاولة دفع نشطة لهذه المدرسة بالفعل.'),{status:409});
 if(existing)await store.delete(lockKey);
 const requestId=crypto.randomBytes(16).toString('hex'),token=crypto.randomBytes(32).toString('hex');
 const lock={requestId,expiresAt:now+PAYMOB_PAYMENT_WINDOW_MS};
 if(!await store.setIfAbsent(lockKey,lock,Math.ceil(PAYMOB_PAYMENT_WINDOW_MS/1000)))throw Object.assign(new Error('هناك محاولة دفع نشطة لهذه المدرسة بالفعل.'),{status:409});
 const request={id:requestId,source:'paymob',schoolId:id,school,amountCents:SUBSCRIPTION_AMOUNT_CENTS,currency:'EGP',createdAt:new Date(now).toISOString(),status:'pending'};
 try{
  request.code=await reserveCode(store,request);
  await store.set(key('request',requestId),request,PAYMENT_REQUEST_TTL);
  await store.set(key('token',hash(token)),requestId,PAYMENT_REQUEST_TTL);
  await store.addMember(key('requests'),requestId);
  await store.addMember(key('pending'),requestId);
 }catch(error){await store.delete(lockKey);throw error}
 return{token,status:'pending',requestId};
}

async function checkPaymobStartRate(store,ip){
 const attempts=await store.increment(key('paymob-attempts',hash(clean(ip)||'unknown')),15*60);
 if(attempts>5)throw Object.assign(new Error('تجاوزت عدد محاولات الدفع المسموح بها مؤقتًا. حاول بعد 15 دقيقة.'),{status:429});
}

async function setPaymobOrderId(store,requestId,orderId){
 const normalizedOrderId=String(orderId);
 if(!/^\d+$/.test(normalizedOrderId))throw Object.assign(new Error('معرّف طلب الدفع غير صالح.'),{status:400});
 const request=await store.get(key('request',requestId));
 if(!request||request.source!=='paymob'||request.status!=='pending')throw Object.assign(new Error('طلب الدفع لم يعد معلقًا.'),{status:409});
 const orderKey=key('paymob-order',normalizedOrderId),existing=await store.get(orderKey);
 if(existing&&existing!==requestId)throw Object.assign(new Error('معرّف طلب الدفع مستخدم بالفعل.'),{status:409});
 if(!existing&&!await store.setIfAbsent(orderKey,requestId,PAYMENT_REQUEST_TTL))throw Object.assign(new Error('معرّف طلب الدفع مستخدم بالفعل.'),{status:409});
 request.paymobOrderId=normalizedOrderId;
 await store.set(key('request',requestId),request,PAYMENT_REQUEST_TTL);
}

async function paymobRequestIdForOrder(store,orderId){
 if(typeof orderId!=='string'||! /^\d+$/.test(orderId))return null;
 return store.get(key('paymob-order',orderId));
}

async function completePaymobRequest(store,requestId,transaction){
 if(typeof requestId!=='string'||!/^[a-f0-9]{32}$/.test(requestId))throw Object.assign(new Error('معرّف طلب الدفع غير صالح.'),{status:400});
 const request=await store.get(key('request',requestId));
 if(!request||request.source!=='paymob')throw Object.assign(new Error('طلب الدفع غير موجود.'),{status:404});
 if(request.status==='approved'){
  if(request.transactionId===String(transaction.id))return{...request,code:request.code};
  throw Object.assign(new Error('تم اعتماد معاملة دفع أخرى لهذا الطلب.'),{status:409});
 }
 if(request.status!=='pending')throw Object.assign(new Error('طلب الدفع لم يعد معلقًا.'),{status:409});
 if(!/^\d+$/.test(String(transaction.id)))throw Object.assign(new Error('معرّف معاملة الدفع غير صالح.'),{status:400});
 if(transaction.amountCents!==SUBSCRIPTION_AMOUNT_CENTS||transaction.currency!=='EGP')throw Object.assign(new Error('قيمة أو عملة معاملة الدفع غير مطابقة.'),{status:409});
 const transactionKey=key('paymob-transaction',String(transaction.id));
 const existing=await store.get(transactionKey);
 if(existing&&existing!==requestId)throw Object.assign(new Error('معرّف معاملة الدفع مستخدم في طلب آخر.'),{status:409});
 if(!existing&&!await store.setIfAbsent(transactionKey,requestId,PAYMENT_RECORD_TTL))throw Object.assign(new Error('معرّف معاملة الدفع مستخدم في طلب آخر.'),{status:409});
 request.transactionId=String(transaction.id);
 request.code=await issueCode(store,request);
 request.status='approved';
 request.reviewedAt=new Date().toISOString();
 await store.set(key('request',requestId),request,PAYMENT_REQUEST_TTL);
 await store.removeMember(key('pending'),requestId);
 const lockKey=key('paymob-school',hash(request.schoolId)),lock=await store.get(lockKey);
 if(lock?.requestId===requestId)await store.delete(lockKey);
 return request;
}

async function failPaymobRequest(store,requestId,transactionId){
 if(typeof requestId!=='string'||!/^[a-f0-9]{32}$/.test(requestId))throw Object.assign(new Error('معرّف طلب الدفع غير صالح.'),{status:400});
 const request=await store.get(key('request',requestId));
 if(!request||request.source!=='paymob')throw Object.assign(new Error('طلب الدفع غير موجود.'),{status:404});
 if(request.status!=='pending')return request;
 request.status='failed';
 request.transactionId=String(transactionId||'');
 request.reviewedAt=new Date().toISOString();
 await store.set(key('request',requestId),request,PAYMENT_REQUEST_TTL);
 await store.removeMember(key('pending'),requestId);
 const lockKey=key('paymob-school',hash(request.schoolId)),lock=await store.get(lockKey);
 if(lock?.requestId===requestId)await store.delete(lockKey);
 return request;
}

async function requestStatus(store,token){
 if(typeof token!=='string'||! /^[a-f0-9]{64}$/.test(token))throw Object.assign(new Error('طلب غير صالح.'),{status:400});
 const requestId=await store.get(key('token',hash(token)));
 if(!requestId)throw Object.assign(new Error('انتهت صلاحية رابط الطلب أو أنه غير صالح.'),{status:404});
 const request=await store.get(key('request',requestId));
 if(!request)throw Object.assign(new Error('لم يتم العثور على الطلب.'),{status:404});
 const createdAt=Date.parse(request.createdAt);
 if(request.source==='paymob'&&request.status==='pending'&&Number.isFinite(createdAt)&&Date.now()-createdAt>=PAYMOB_PAYMENT_WINDOW_MS){
  request.status='failed';
  request.reviewedAt=new Date().toISOString();
  await store.set(key('request',requestId),request,PAYMENT_REQUEST_TTL);
  await store.removeMember(key('pending'),requestId);
  const lockKey=key('paymob-school',hash(request.schoolId)),lock=await store.get(lockKey);
  if(lock?.requestId===requestId)await store.delete(lockKey);
 }
 return{
  status:request.status,
  // Manual-transfer school codes are shared by the administrator over WhatsApp, never exposed by the public status endpoint.
  code:null,
  paymentMethod:request.source==='paymob'?(request.status==='pending'&&!request.paymobOrderId?'legacy-paymob':'paymob'):'vodafone-cash'
 };
}

async function createSchoolAccess(store,body,ip){
 const school=validateSchoolDetails(body?.school),id=schoolId(school),code=clean(body.code);
 const attemptsKey=key('access-attempts',hash(ip||'unknown')),now=Date.now(),attempts=await store.get(attemptsKey);
 if(attempts&&attempts.resetAt>now&&attempts.count>=5)throw Object.assign(new Error('توقفت محاولات الدخول مؤقتًا. حاول بعد 15 دقيقة.'),{status:429});
 const assigned=await store.get(key('by-school',hash(id)));
 const record=await store.get(key('code',code));
 if(!/^\d{4}$/.test(code)||assigned!==code||record?.schoolId!==id||record?.active!==true||record?.suspended===true){
  const count=attempts&&attempts.resetAt>now?attempts.count+1:1;
  await store.set(attemptsKey,{count,resetAt:now+15*60*1000},15*60);
  throw Object.assign(new Error('كود المدرسة غير صحيح لهذه المدرسة.'),{status:401});
 }
 await store.delete(attemptsKey);
 const token=crypto.randomBytes(32).toString('hex'),expiresAt=Date.now()+ACCESS_TOKEN_TTL*1000;
 await store.set(key('access',hash(token)),{schoolId:id,expiresAt},ACCESS_TOKEN_TTL);
 await store.addMember(key('school-access-tokens',hash(id)),hash(token));
 return{token,expiresAt,schoolId:id};
}

async function createAdminAccess(store,password,ip,expectedPassword){
 await authorizeAdmin(store,password,ip,expectedPassword);
 const token=crypto.randomBytes(32).toString('hex'),expiresAt=Date.now()+ACCESS_TOKEN_TTL*1000;
 await store.set(key('access',hash(token)),{schoolId:'*',isAdmin:true,expiresAt},ACCESS_TOKEN_TTL);
 return{token,expiresAt};
}

async function authorizeSchoolAccess(store,token,id){
 if(typeof token!=='string'||! /^[a-f0-9]{64}$/i.test(token))throw Object.assign(new Error('يلزم كود دخول صالح.'),{status:401});
 const access=await store.get(key('access',hash(token)));
 if(!access||typeof access!=='object'||!Number.isFinite(access.expiresAt)||access.expiresAt<=Date.now())throw Object.assign(new Error('انتهت صلاحية الدخول. أدخل كود المدرسة مجددًا.'),{status:401});
 if(access.isAdmin===true)return;
 if(access.schoolId!==id)throw Object.assign(new Error('كود الدخول لا يخص هذه المدرسة.'),{status:403});
}

async function reserveCode(store,request){
 const bySchoolKey=key('by-school',hash(request.schoolId));
 const existing=await store.get(bySchoolKey);
 if(existing){
  const codeKey=key('code',existing),record=await store.get(codeKey);
  if(record&&record.schoolId!==request.schoolId)throw Object.assign(new Error('كود المدرسة مرتبط بمدرسة أخرى.'),{status:409});
  if(!record)await store.setIfAbsent(codeKey,{code:existing,schoolId:request.schoolId,school:request.school,issuedAt:new Date().toISOString(),active:false});
  await store.addMember(key('codes'),existing);
  return existing;
 }
 const isSadat=request.schoolId===SADAT_ID;
 for(let attempt=0;attempt<100;attempt++){
  const code=isSadat?'3003':String(crypto.randomInt(3004,10000));
  const record={code,schoolId:request.schoolId,school:request.school,issuedAt:new Date().toISOString(),active:false};
  if(!await store.setIfAbsent(key('code',code),record)){
   const assigned=await store.get(key('code',code));
   if(assigned?.schoolId===request.schoolId){
    const linked=await store.setIfAbsent(bySchoolKey,code);
    if(linked||await store.get(bySchoolKey)===code){await store.addMember(key('codes'),code);return code}
    return store.get(bySchoolKey);
   }
   if(isSadat)throw Object.assign(new Error('كود 3003 مستخدم بالفعل لمدرسة أخرى.'),{status:409});
   continue;
  }
  if(!await store.setIfAbsent(bySchoolKey,code)){
   const assigned=await store.get(bySchoolKey);
   if(assigned===code){await store.addMember(key('codes'),code);return code}
   await store.delete(key('code',code));
   return assigned;
  }
  await store.addMember(key('codes'),code);
  return code;
 }
 throw Object.assign(new Error('تعذر إنشاء كود مدرسة فريد. حاول مرة أخرى.'),{status:503});
}

async function issueCode(store,request){
 const code=await reserveCode(store,request),recordKey=key('code',code),record=await store.get(recordKey);
 if(!record||record.schoolId!==request.schoolId)throw Object.assign(new Error('كود المدرسة مرتبط بمدرسة أخرى.'),{status:409});
 if(record.active===false){
  record.active=true;
  record.activatedAt=new Date().toISOString();
  await store.set(recordKey,record,PAYMENT_RECORD_TTL);
 }
 return code;
}

async function reviewRequest(store,requestId,action){
 if(!['approve','reject'].includes(action))throw Object.assign(new Error('الإجراء غير صالح.'),{status:400});
 const request=await store.get(key('request',requestId));
 if(!request)throw Object.assign(new Error('لم يتم العثور على طلب المدرسة.'),{status:404});
 if(request.source==='paymob')throw Object.assign(new Error('لا يمكن اعتماد طلب Paymob يدويًا.'),{status:409});
 if(request.status==='approved')return{...request,code:request.code};
 if(request.status==='rejected')return request;
 if(action==='approve'){
  request.code=await issueCode(store,request);
  request.status='approved';
 }else request.status='rejected';
 request.reviewedAt=new Date().toISOString();
 await store.set(key('request',requestId),request,60*60*24*365);
 await store.removeMember(key('pending'),requestId);
 return request;
}

async function listAdminData(store,level){
 const[pendingIds,codeIds]=await Promise.all([store.members(key('pending')),store.members(key('codes'))]);
 const[requests,codes]=await Promise.all([
  store.getMany(pendingIds.map(id=>key('request',id))),
  store.getMany(codeIds.map(code=>key('code',code)))
 ]);
 return{
  pending:requests.filter(item=>item?.status==='pending'&&item.source!=='paymob'&&(!level||item.school?.level===level)).map(item=>({id:item.id,schoolId:item.schoolId,school:item.school,reference:item.reference,code:item.code||null,amountCents:item.amountCents||SUBSCRIPTION_AMOUNT_CENTS,createdAt:item.createdAt})),
  codes:codes.filter(item=>item?.code&&item?.school&&(!level||item.school.level===level)).map(({code,school,issuedAt,active,suspended})=>({code,school:school.sch,level:school.level,dir:school.dir,adm:school.adm,head:school.head||'',schoolId:schoolId(school),active:active===true&&!suspended,suspended:suspended===true,issuedAt})).sort((a,b)=>a.school.localeCompare(b.school,'ar'))
 };
}

async function authorizeAdmin(store,password,ip,expectedPassword){
 if(!expectedPassword)throw Object.assign(new Error('كلمة مرور قسم الأكواد غير مضبوطة على الخادم.'),{status:503});
 const attemptsKey=key('admin-attempts',hash(ip||'unknown'));
 const now=Date.now(),attempts=await store.get(attemptsKey);
 if(attempts&&attempts.resetAt>now&&attempts.count>=5)throw Object.assign(new Error('تم إيقاف المحاولات مؤقتًا. حاول بعد 15 دقيقة.'),{status:429});
 const supplied=Buffer.from(String(password||'')),expected=Buffer.from(String(expectedPassword));
 const valid=supplied.length===expected.length&&crypto.timingSafeEqual(supplied,expected);
 if(!valid){
  const count=attempts&&attempts.resetAt>now?attempts.count+1:1;
  await store.set(attemptsKey,{count,resetAt:now+15*60*1000},15*60);
  throw Object.assign(new Error('كلمة المرور غير صحيحة.'),{status:401});
 }
 await store.delete(attemptsKey);
}

module.exports={SUBSCRIPTION_AMOUNT_CENTS,createRedisStore,createFileStore,schoolId,submitRequest,createPaymobRequest,checkPaymobStartRate,setPaymobOrderId,paymobRequestIdForOrder,completePaymobRequest,failPaymobRequest,requestStatus,createSchoolAccess,createAdminAccess,authorizeSchoolAccess,reviewRequest,listAdminData,authorizeAdmin,registerSchool,listRegisteredSchools,activateSchoolCode,updateRegisteredSchool,deleteRegisteredSchool,setSchoolCodeSuspended};
