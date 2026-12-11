const latest = new Map();
let revision = 0;
let storm = null;

function publish(batch) {
  for (const update of batch) {
    if (update.revision > (latest.get(update.id)?.revision ?? 0)) latest.set(update.id,update);
  }
  postMessage(batch);
}

onmessage = ({data}) => {
  if (data==='one') {
    const current = ++revision;
    publish([{id:'0/1/1',revision:current,sold:current%2===1}]);
    if (current===1) setTimeout(()=>publish([{id:'0/1/1',revision:0,sold:false}]),65);
  } else if (data==='snapshot') {
    publish([...latest.values()]);
  } else if (data==='storm' && !storm) {
    let index=0;
    storm=setInterval(()=>{
      const batch=[];
      for(let i=0;i<16;i++,index++){
        const row=2+(index%13);
        const col=1+((index*7)%17);
        const id=`${index%2}/${row}/${col}`;
        batch.push({id,revision:(latest.get(id)?.revision??0)+1,sold:index%3!==0});
      }
      publish(batch);
      if(index===512){clearInterval(storm);storm=null;postMessage([])}
    },31);
  }
};
