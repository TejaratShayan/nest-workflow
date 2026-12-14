// Executable smoke test. Install all four Nest Infra packages and NestJS 12 first.
require('reflect-metadata');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'nest-infra-example-'));
const ex=require('@nest-infra/exception'),wf=require('@nest-infra/workflow'),pg=require('@nest-infra/prisma-generator'),log=require('@nest-infra/logger');
const {Module,Controller,Get,HttpStatus}=require('@nestjs/common'),{NestFactory}=require('@nestjs/core');
(async()=>{
 for(const [n,m] of Object.entries({exception:ex,workflow:wf,prisma:pg,logger:log}))console.log('IMPORT PASS '+n+' '+Object.keys(m).length+' exports');
 const forbid=async()=>{throw Error('Unexpected transaction/outbox')};
 const definition={key:'smoke',createInitialState:()=>({value:''}),steps:[{metadata:{key:'greet',name:'Greet',version:1,boundary:wf.ExecutionBoundary.NoTransaction},async execute(input,state){state.value='Hello '+input.name}}]};
 class TestController{hello(){return {ok:true}}}
 Get()(TestController.prototype,'hello',Object.getOwnPropertyDescriptor(TestController.prototype,'hello'));Controller('probe')(TestController);
 class AppModule{}
 Module({imports:[wf.WorkflowModule.register({providers:[{provide:wf.WORKFLOW_TRANSACTION_MANAGER,useValue:{runInTransaction:forbid,runWithoutTransaction:fn=>fn()}},{provide:wf.WORKFLOW_OUTBOX,useValue:{enqueue:forbid,dispatchSync:forbid}}]}),log.NestInfraLoggerModule.forRoot({serviceName:'smoke',environment:'test',requestLogger:{enabled:true,rest:true},fluentBit:{enabled:false}})],controllers:[TestController]})(AppModule);
 const app=await NestFactory.create(AppModule,{logger:false});
 try{
 const c=app.get(wf.WorkflowCompiler);c.register(definition);
 assert.deepEqual(await app.get(wf.WorkflowExecutor).execute(c.compile('smoke'),{name:'Ada'}),{value:'Hello Ada'});
 const e=new ex.NestInfraBaseException({devKey:'TEST_1001',message:'Missing',httpStatus:HttpStatus.NOT_FOUND});
 assert.equal(e.getResponse().devKey,'TEST_1001');
 fs.mkdirSync(path.join(temp,'schemas'));fs.writeFileSync(path.join(temp,'schemas/document.json'),JSON.stringify({name:'Document',table:'documents',fields:[{name:'id',type:'uuid',primary:true,default:'uuid'},{name:'title',type:'string',length:200}]}));
 const schema=pg.generateSchema({schemasDir:path.join(temp,'schemas'),output:path.join(temp,'schema.prisma'),schema:'example_app'});
 assert.match(schema,/model Document/);
 await app.listen(0,'127.0.0.1');const res=await fetch(await app.getUrl()+'/probe');assert.equal(res.status,200);assert.ok(res.headers.get('x-request-id'));assert.deepEqual(await res.json(),{ok:true});
 console.log('PASS actual Nest bootstrap + workflow execution + exception + schema generation + HTTP correlation');
 }finally{await app.close();fs.rmSync(temp,{recursive:true,force:true})}
})().catch(e=>{console.error(e);process.exitCode=1});
