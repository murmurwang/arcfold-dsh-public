// Subprocess fixture: only synthetic originals and the product's SQLite file
// cross the process boundary. No task or model state is injected.
import { readFileSync,writeFileSync } from 'node:fs';
import { TreeRepository } from '../../src/tree/repository.mjs';
import { EpisodeScheduler } from '../../src/tree/episode-scheduler.mjs';
import { digest } from '../../src/tree/contracts.mjs';

const [treeFilename,file]=process.argv.slice(2);
const originals=new Map(JSON.parse(readFileSync(file)));
const repo=new TreeRepository({treeFilename,userId:'fixture-user'});
const calls=[];
const scheduler=new EpisodeScheduler({repo,maxBytes:38000,now:()=>600000,
  resolveSource:ref=>originals.get(digest(ref)),
  invoke({input,prompt,key}) {
    const output=input.stage==='review' ? {findings:input.readResults.map(r=>({
      judgment:'合成条件和例外',itemIds:[],sourceRefs:[r.id]
    }))} : {groups:[]};
    calls.push({input,prompt,key,output});
    return output;
  }});
scheduler.initialize();
const task=scheduler.tasks.find(t=>t.kind==='space');
scheduler.retry(task.id);
await scheduler.drain();
writeFileSync(file+'.result',JSON.stringify({calls,tasks:scheduler.tasks}));
repo.close();
