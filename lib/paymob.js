const crypto=require('crypto');

const API_URL='https://accept.paymob.com/v1/intention/';
const CHECKOUT_URL='https://eg.checkout.paymob.com/';
const SUBSCRIPTION_AMOUNT_CENTS=6000;

function getPaymobConfig(env=process.env,port=3000){
 const publicBaseUrl=String(env.APP_BASE_URL||(
  env.VERCEL_URL?'https://'+env.VERCEL_URL:'http://localhost:'+port
 )).replace(/\/+$/,'');
 let parsedBaseUrl;
 try{parsedBaseUrl=new URL(publicBaseUrl)}catch(error){
  throw Object.assign(new Error('APP_BASE_URL must be a valid absolute URL.'),{code:'PAYMOB_CONFIG'});
 }
 if(parsedBaseUrl.protocol!=='https:'&&parsedBaseUrl.hostname!=='localhost'&&parsedBaseUrl.hostname!=='127.0.0.1'){
  throw Object.assign(new Error('APP_BASE_URL must use HTTPS.'),{code:'PAYMOB_CONFIG'});
 }

 const config={
  secretKey:String(env.PAYMOB_SECRET_KEY||'').trim(),
  publicKey:String(env.PAYMOB_PUBLIC_KEY||'').trim(),
  integrationId:String(env.PAYMOB_WALLET_INTEGRATION_ID||'').trim(),
  hmacSecret:String(env.PAYMOB_HMAC_SECRET||'').trim(),
  publicBaseUrl
 };
 if(!config.secretKey||!config.publicKey||!config.integrationId||!config.hmacSecret){
  throw Object.assign(new Error('Paymob wallet payment is not fully configured.'),{code:'PAYMOB_CONFIG'});
 }
 if(!/^\d+$/.test(config.integrationId)){
  throw Object.assign(new Error('PAYMOB_WALLET_INTEGRATION_ID must be numeric.'),{code:'PAYMOB_CONFIG'});
 }
 return config;
}

async function createPaymobCheckout({requestId,school,phoneNumber,email,config,fetchImpl=global.fetch}){
 if(typeof fetchImpl!=='function')throw new Error('Fetch is unavailable in this Node.js runtime.');
 const baseUrl=config.publicBaseUrl;
 const body={
  amount:SUBSCRIPTION_AMOUNT_CENTS,
  currency:'EGP',
  payment_methods:[Number(config.integrationId)],
  items:[{
   name:'School grade-book subscription',
   amount:SUBSCRIPTION_AMOUNT_CENTS,
   description:'One-time school subscription',
   quantity:1
  }],
  billing_data:{
   first_name:school.head.trim().split(/\s+/)[0].slice(0,50),
   last_name:school.head.trim().split(/\s+/).slice(1).join(' ').slice(0,50)||'School',
   phone_number:phoneNumber,
   country:'Egypt',
   email
  },
  special_reference:requestId,
  expiration:900,
  notification_url:baseUrl+'/api/paymob-webhook',
  redirection_url:baseUrl+'/?payment=return'
 };
 const controller=new AbortController();
 const timeout=setTimeout(()=>controller.abort(),15000);
 let response,result;
 try{
  response=await fetchImpl(API_URL,{
   method:'POST',
   headers:{
    Authorization:'Token '+config.secretKey,
    'Content-Type':'application/json'
   },
   body:JSON.stringify(body),
   signal:controller.signal
  });
  try{result=await response.json()}catch(error){result=null}
 }finally{clearTimeout(timeout)}
 if(!response.ok){
  const error=new Error('Paymob could not create the payment checkout.');
  error.status=503;
  error.providerStatus=response.status;
  throw error;
 }
 if(!result||typeof result.client_secret!=='string'||!result.client_secret||
  !Number.isSafeInteger(Number(result.intention_order_id))){
  throw Object.assign(new Error('Paymob returned an incomplete checkout response.'),{status:503});
 }
 const checkout=new URL(CHECKOUT_URL);
 checkout.searchParams.set('publicKey',config.publicKey);
 checkout.searchParams.set('clientSecret',result.client_secret);
 return{checkoutUrl:checkout.toString(),orderId:String(result.intention_order_id)};
}

const HMAC_FIELDS=[
 'amount_cents','created_at','currency','error_occured','has_parent_transaction',
 'id','integration_id','is_3d_secure','is_auth','is_capture','is_refunded',
 'is_standalone_payment','is_voided','order_id','owner','pending',
 'source_data.pan','source_data.sub_type','source_data.type','success'
];

function nestedValue(object,path){
 return path.split('.').reduce((value,key)=>value&&value[key]!==undefined?value[key]:undefined,object);
}

function verifyPaymobHmac(payload,receivedHmac,secret){
 if(!payload||typeof payload!=='object'||!payload.obj||typeof receivedHmac!=='string'||!secret)return false;
 const values=HMAC_FIELDS.map(field=>{
  const path=field==='id'?'obj.id':field==='order_id'?'obj.order.id':'obj.'+field;
  const value=nestedValue(payload,path);
  return value===undefined||value===null?'':String(value);
 }).join('');
 const expected=crypto.createHmac('sha512',secret).update(values).digest('hex');
 const supplied=receivedHmac.trim().toLowerCase();
 if(!/^[a-f0-9]{128}$/.test(supplied))return false;
 return crypto.timingSafeEqual(Buffer.from(expected,'hex'),Buffer.from(supplied,'hex'));
}

module.exports={
 API_URL,CHECKOUT_URL,SUBSCRIPTION_AMOUNT_CENTS,
 getPaymobConfig,createPaymobCheckout,verifyPaymobHmac
};
