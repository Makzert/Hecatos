import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { createBrainHostServer, type ManagedBrainHost } from "./host.ts";

test("consensus bearer can verify local Host identity but cannot access session APIs",async()=>{
 const host={runtime:{executable:false,leadership:{clusterId:"cluster",replicaId:"local",leaderUrl:"http://remote"}},options:{identity:{expectedClusterId:"cluster",expectedReplicaId:"local"},peerHosts:{"http://remote":"http://remote-host"}}} as unknown as ManagedBrainHost;
 const server=createBrainHostServer(host,"host-secret","brain-secret");server.listen(0,"127.0.0.1");await once(server,"listening");
 const base=`http://127.0.0.1:${(server.address() as any).port}`;
 try{
  const health=await fetch(`${base}/health`,{headers:{authorization:"Bearer brain-secret"}});assert.equal(health.status,200);
  const value=await health.json() as any;assert.equal(value.clusterId,"cluster");assert.equal(value.replicaId,"local");assert.equal(value.executable,false);
  assert.equal((await fetch(`${base}/sessions`,{headers:{authorization:"Bearer brain-secret"}})).status,401);
  assert.equal((await fetch(`${base}/health`,{method:"POST",headers:{authorization:"Bearer brain-secret"}})).status,401);
  assert.equal((await fetch(`${base}/health`,{headers:{authorization:"Bearer host-secret"}})).status,200);
  assert.equal((await fetch(`${base}/health`)).status,401);
 }finally{server.closeAllConnections();await new Promise<void>((resolve)=>server.close(()=>resolve()));}
});
