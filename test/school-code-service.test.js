const test=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const{
 createFileStore,submitRequest,createPaymobPayment,processPaymobNotification,requestStatus,createSchoolAccess,createAdminAccess,authorizeSchoolAccess,reviewRequest,listAdminData,authorizeAdmin
}=require('../lib/school-code-service');

class MemoryStore{
 constructor(){this.values=new Map()}
 async get(key){return this.values.get(key)??null}
 async set(key,value){this.values.set(key,value)}
 async setIfAbsent(key,value){if(this.values.has(key))return false;this.values.set(key,value);return true}
 async delete(key){this.values.delete(key)}
 async increment(key){const next=(Number(this.values.get(key))||0)+1;this.values.set(key,next);return next}
 async addMember(key,value){const members=new Set(this.values.get(key)||[]);members.add(String(value));this.values.set(key,[...members])}
 async removeMember(key,value){this.values.set(key,(this.values.get(key)||[]).filter(item=>item!==String(value)))}
 async members(key){return this.values.get(key)||[]}
 async getMany(keys){return keys.map(key=>this.values.get(key)??null)}
}

const paymobConfig={
 secretKey:'sk_test_example',publicKey:'pk_test_example',integrationId:'4567',
 hmacSecret:'hmac-test-secret',publicBaseUrl:'https://grades.example.test'
};
const sadat={school:{dir:'الدقهلية',adm:'إدارة السنبلاوين التعليمية',sch:'مدرسة السادات الثانوية للبنين',level:'ثانوي',head:'مدير المدرسة'},reference:'VC-3003-001'};
const other={school:{dir:'الدقهلية',adm:'إدارة أخرى',sch:'مدرسة جديدة',level:'ثانوي',head:'مدير المدرسة'},reference:'VC-OTHER-001'};

function findPaymobRequest(store){
 return [...store.values.entries()].find(([key,value])=>key.includes(':request:')&&value?.source==='paymob')?.[1];
}

function signPaymobEvent(event){
 const obj=event.obj,values=[
  obj.amount_cents,obj.created_at,obj.currency,obj.error_occured,obj.has_parent_transaction,
  obj.id,obj.integration_id,obj.is_3d_secure,obj.is_auth,obj.is_capture,obj.is_refunded,
  obj.is_standalone_payment,obj.is_voided,obj.order.id,obj.owner,obj.pending,
  obj.source_data.pan,obj.source_data.sub_type,obj.source_data.type,obj.success
 ].map(value=>value===undefined||value===null?'':String(value)).join('');
 return crypto.createHmac('sha512',paymobConfig.hmacSecret).update(values).digest('hex');
}

async function createPaymobOrder(store,school=other.school){
 const result=await createPaymobPayment(store,{school,phoneNumber:'01091297793',email:'school.test@example.com'},paymobConfig,async(url,options)=>{
  assert.equal(url,'https://accept.paymob.com/v1/intention/');
  assert.equal(options.headers.Authorization,'Token '+paymobConfig.secretKey);
  const body=JSON.parse(options.body);
  assert.equal(body.amount,6000);
  assert.deepEqual(body.payment_methods,[4567]);
  assert.equal(body.currency,'EGP');
  assert.equal(body.billing_data.email,'school.test@example.com');
  assert.match(body.notification_url,/\/api\/paymob-webhook$/);
  assert.match(body.redirection_url,/\?payment=return$/);
  return{ok:true,json:async()=>({client_secret:'egy_csk_test_example',intention_order_id:987654})};
 });
 return{result,request:findPaymobRequest(store)};
}

function successfulPaymobEvent(request){
 return{type:'TRANSACTION',obj:{
  id:123456,pending:false,amount_cents:6000,currency:'EGP',error_occured:false,
  has_parent_transaction:false,integration_id:4567,is_3d_secure:false,is_auth:false,
  is_capture:false,is_refunded:false,is_standalone_payment:true,is_voided:false,
  order:{id:987654,amount_cents:6000,merchant_order_id:request.id},
  owner:123,source_data:{pan:'1234',sub_type:'Vodafone Cash',type:'wallet'},success:true
 }};
}

test('Paymob checkout creation uses fixed EGP amount and a wallet-specific integration',async()=>{
 const store=new MemoryStore(),{result,request}=await createPaymobOrder(store);
 assert.equal(result.status,'pending');
 assert.match(result.checkoutUrl,/^https:\/\/eg\.checkout\.paymob\.com\/\?publicKey=pk_test_example&clientSecret=egy_csk_test_example$/);
 assert.equal(request.status,'pending');
 assert.equal(request.amountCents,6000);
 assert.equal((await requestStatus(store,result.token)).status,'pending');
});

test('only a valid successful Paymob callback issues a school code',async()=>{
 const store=new MemoryStore(),{result,request}=await createPaymobOrder(store,sadat.school);
 const event=successfulPaymobEvent(request);
 const first=await processPaymobNotification(store,event,signPaymobEvent(event),paymobConfig);
 assert.equal(first.status,'approved');
 assert.equal(first.code,'3003');
 assert.match(first.code,/^[3-9]\d{3}$/);
 assert.deepEqual(await requestStatus(store,result.token),{status:'approved',code:first.code});
 const duplicate=await processPaymobNotification(store,event,signPaymobEvent(event),paymobConfig);
 assert.deepEqual(duplicate,first);
 assert.equal((await listAdminData(store)).codes.length,1);
});

test('Paymob callback signature and amount are verified before issuing a code',async()=>{
 const store=new MemoryStore(),{result,request}=await createPaymobOrder(store);
 const event=successfulPaymobEvent(request);
 await assert.rejects(processPaymobNotification(store,event,'0'.repeat(128),paymobConfig),{status:401});
 event.obj.amount_cents=5000;
 await processPaymobNotification(store,event,signPaymobEvent(event),paymobConfig);
 assert.deepEqual(await requestStatus(store,result.token),{status:'failed',code:null});
 assert.equal((await listAdminData(store)).codes.length,0);
});

test('active Paymob checkout blocks duplicate charges and a declined result releases it',async()=>{
 const store=new MemoryStore(),{request}=await createPaymobOrder(store);
 await assert.rejects(createPaymobPayment(store,{school:other.school,phoneNumber:'01091297793',email:'school.test@example.com'},paymobConfig),{status:409});
 const event=successfulPaymobEvent(request);
 event.obj.success=false;
 event.obj.error_occured=true;
 await processPaymobNotification(store,event,signPaymobEvent(event),paymobConfig);
 const retry=await createPaymobOrder(store);
 const requests=[...store.values.values()].filter(value=>value?.source==='paymob');
 assert.equal(requests.length,2);
 assert.notEqual(requests[1].id,request.id);
 assert.equal((await requestStatus(store,retry.result.token)).status,'pending');
});

test('Paymob payment requires a valid Egyptian wallet number and billing email',async()=>{
 const store=new MemoryStore();
 await assert.rejects(createPaymobPayment(store,{school:other.school,phoneNumber:'123',email:'school.test@example.com'},paymobConfig),{status:400});
 await assert.rejects(createPaymobPayment(store,{school:other.school,phoneNumber:'01091297793',email:''},paymobConfig),{status:400});
 assert.equal(findPaymobRequest(store),undefined);
});

test('school code is withheld until manual approval and Sadat receives 3003',async()=>{
 const store=new MemoryStore(),request=await submitRequest(store,sadat);
 assert.deepEqual(await requestStatus(store,request.token),{status:'pending',code:null});
 const admin=await listAdminData(store);
 const id=admin.pending[0].id;
 assert.equal((await reviewRequest(store,id,'approve')).code,'3003');
 assert.deepEqual(await requestStatus(store,request.token),{status:'approved',code:'3003'});
 assert.equal((await listAdminData(store)).codes[0].code,'3003');
});

test('new approved schools receive distinct four-digit codes above 3003',async()=>{
 const store=new MemoryStore();
 const first=await submitRequest(store,other);
 const second=await submitRequest(store,{...other,school:{...other.school,sch:'مدرسة أخرى'},reference:'VC-OTHER-002'});
 const pending=(await listAdminData(store)).pending;
 const codes=await Promise.all(pending.map(item=>reviewRequest(store,item.id,'approve')));
 assert.notEqual(codes[0].code,codes[1].code);
 assert.ok(codes.every(item=>/^[3-9]\d{3}$/.test(item.code)&&item.code!=='3003'));
 assert.equal((await requestStatus(store,first.token)).status,'approved');
 assert.equal((await requestStatus(store,second.token)).status,'approved');
});

test('simultaneous approvals for one school issue only one code',async()=>{
 const store=new MemoryStore();
 await submitRequest(store,other);
 await submitRequest(store,{...other,reference:'VC-OTHER-003'});
 const requests=(await listAdminData(store)).pending;
 const results=await Promise.all(requests.map(item=>reviewRequest(store,item.id,'approve')));
 assert.equal(results[0].code,results[1].code);
 assert.equal((await listAdminData(store)).codes.length,1);
});

test('approved school codes create access tokens scoped to that school',async()=>{
 const store=new MemoryStore();
 await submitRequest(store,sadat);
 const id=(await listAdminData(store)).pending[0].id;
 await reviewRequest(store,id,'approve');
 const access=await createSchoolAccess(store,{school:sadat.school,code:'3003'});
 await authorizeSchoolAccess(store,access.token,access.schoolId);
 await assert.rejects(authorizeSchoolAccess(store,access.token,'different-school'),{status:403});
 await assert.rejects(createSchoolAccess(store,{school:other.school,code:'3003'}),{status:401});
});

test('school access code attempts are rate limited',async()=>{
 const store=new MemoryStore();
 await submitRequest(store,sadat);
 const id=(await listAdminData(store)).pending[0].id;
 await reviewRequest(store,id,'approve');
 for(let i=0;i<5;i++)await assert.rejects(createSchoolAccess(store,{school:sadat.school,code:'9999'},'127.0.0.1'),{status:401});
 await assert.rejects(createSchoolAccess(store,{school:sadat.school,code:'3003'},'127.0.0.1'),{status:429});
});

test('administrator can bypass school payment with the server password',async()=>{
 const store=new MemoryStore();
 const access=await createAdminAccess(store,'121212','127.0.0.1','121212');
 await authorizeSchoolAccess(store,access.token,'school-not-yet-paid');
 await assert.rejects(createAdminAccess(store,'wrong','127.0.0.1','121212'),{status:401});
});

test('file-backed ledger persists the approved school code',async()=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rasd-school-codes-'));
 try{
  const file=path.join(directory,'ledger.json');
  const store=createFileStore(file),request=await submitRequest(store,other);
  const id=(await listAdminData(store)).pending[0].id;
  await reviewRequest(store,id,'approve');
  const reopened=createFileStore(file);
  assert.equal((await requestStatus(reopened,request.token)).status,'approved');
  assert.equal((await listAdminData(reopened)).codes.length,1);
 }finally{fs.rmSync(directory,{recursive:true,force:true})}
});

test('duplicate payment references and rejected requests cannot yield a code',async()=>{
 const store=new MemoryStore(),first=await submitRequest(store,other);
 await assert.rejects(submitRequest(store,{...other,school:{...other.school,sch:'مدرسة ثالثة'}}),{status:409});
 const id=(await listAdminData(store)).pending[0].id;
 await reviewRequest(store,id,'reject');
 assert.deepEqual(await requestStatus(store,first.token),{status:'rejected',code:null});
 assert.equal((await listAdminData(store)).codes.length,0);
});

test('admin PIN attempts are rate limited on the server',async()=>{
 const store=new MemoryStore();
 for(let i=0;i<5;i++)await assert.rejects(authorizeAdmin(store,'wrong','127.0.0.1','121212'),{status:401});
 await assert.rejects(authorizeAdmin(store,'121212','127.0.0.1','121212'),{status:429});
});
