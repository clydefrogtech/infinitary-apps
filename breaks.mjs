// Runs each named test against code broken on purpose, in a throwaway copy, and says which failed.
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
const O="src/core/orchestrator/";
const B=O+"endedDraft.bounded.test.ts", C=O+"carriedPicks.test.ts";
const breaks=[
 ["the card tells its author",O+"carriedPicks.ts","    if (!take) return;\n","    if (!take) return;\n    card.meta = `${card.meta} picks brought over`;\n",[B,C]],
];
const run=(files)=>{const r=spawnSync("npx",["vitest","run",...files,"--reporter=json","--maxWorkers=1"],{encoding:"utf8",maxBuffer:1e9});
 try{const j=JSON.parse(r.stdout.slice(r.stdout.indexOf('{"num')));return j.testResults.flatMap(f=>f.assertionResults.map(a=>({f:f.name.split("/").pop(),t:a.fullName,s:a.status,m:(a.failureMessages[0]??"").split("\n")[0].slice(0,220)})));}catch{return [{f:"?",t:r.stdout.slice(-400)+r.stderr.slice(-400),s:"crash",m:""}];}};
const all=[...new Set(breaks.flatMap(b=>b[4]))];
const base=run(all);console.log("UNBROKEN",base.filter(x=>x.s==="passed").length,"passed;",JSON.stringify(base.filter(x=>x.s!=="passed")));
for(const [name,file,from,to,tests] of breaks){const s=readFileSync(file,"utf8");if(s.split(from).length!==2){console.log("NOT APPLIED",name);continue;}
 writeFileSync(file,s.replace(from,()=>to));try{const r=run(tests).filter(x=>x.s!=="passed");console.log(`BREAK ${name}: ${r.length} failed`);for(const x of r.slice(0,6))console.log("   ",x.s,x.f,"|",x.t,"|",x.m);}finally{writeFileSync(file,s);}}
