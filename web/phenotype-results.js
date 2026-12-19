'use strict';
const SummaryMetrics=(()=>{
 const canonical=key=>String(key).replace(/_px/g,'_um');
 const labels={median_midbody_width_um:'中部体宽',median_length_um:'中位体长',mean_width_um:'平均体宽',median_width_um:'中位体宽',median_area_um2:'中位面积',median_volume_estimate_um3:'中位体积估算',mean_speed_um_s:'平均运动速度',median_body_extension:'中位身体伸展度',median_length_width_ratio:'中位长宽比',median_midbody_abs_curvature_per_um:'中位中段曲率'};
 const coreKeys=['median_length_um','median_midbody_width_um','mean_speed_um_s','median_body_extension'];
 const numeric=value=>value!==null&&value!==undefined&&value!==''&&typeof value!=='boolean'&&Number.isFinite(Number(value));
 const number=(value,digits=3)=>numeric(value)?Number(value).toLocaleString('zh-CN',{maximumFractionDigits:digits}):'—';
 const label=metric=>labels[canonical(metric.key)]||metric.label;
 const find=(worm,key)=>worm.metrics.find(metric=>canonical(metric.key)===key);
 const core=worm=>coreKeys.map(key=>find(worm,key)||{key,label:labels[key],value:null,unit:'',status:'missing',recorded:false,note:'此结果未记录该指标。'});
 function display(metric){
  const key=canonical(metric.key);
  const physicalCurvature=key.includes('curvature') && ['μm⁻¹','µm⁻¹'].includes(metric.unit);
  const unit=physicalCurvature?'mm⁻¹':metric.unit||'';
  if(!numeric(metric.value))return {value:'—',unit};
  const value=Number(metric.value)*(physicalCurvature?1000:1);
  const digits=key.endsWith('_count')?0:/length_um$|width_um$|area_um2$|volume_estimate_um3$/.test(key)?1:2;
  const rounded=number(value,digits);
  return {value:value!==0 && Number(rounded)===0?value.toExponential(1):rounded,unit};
 }
 function detail(metric,worm){
  const coverage=[];
  if(numeric(metric.valid_frames)){
   const total=numeric(worm.frames)?' / '+number(worm.frames,0):'';
   coverage.push(`有效 ${number(metric.valid_frames,0)}${total} 帧`);
  }
  if(numeric(metric.valid_duration_s)){
   const seconds=metric.valid_duration_s>0&&metric.valid_duration_s<0.001?'<0.001':number(metric.valid_duration_s);
   coverage.push((coverage.length?'':'有效观察 ')+seconds+' 秒');
  }
  return {name:label(metric),...display(metric),note:metric.note||(numeric(metric.value)?'':'缺少可靠数据。'),definition:metric.definition||'',
   coverage:metric.recorded===false?'此项未记录':coverage.join(' · ')||'观察范围未记录'};
 }
 function columns(data){const seen=new Set(),out=[];for(const worm of data.worms)for(const m of worm.metrics){const key=canonical(m.key);if(!seen.has(key)){seen.add(key);out.push(m);}}return out;}
 const coverageFields=[['valid_frames','有效帧数'],['valid_duration_s','有效时长 (s)']];
 const columnTitle=m=>label(m)+(m.unit?` (${m.unit})`:'');
 const encodeRows=rows=>rows.map(row=>row.map(value=>'"'+String(value??'').replace(/"/g,'""')+'"').join(',')).join('\r\n');
 function csv(data){
  const metrics=columns(data);
  const indexed=data.worms.map(worm=>new Map(worm.metrics.map(m=>[canonical(m.key),m])));
  const coverage=[];
  for(const m of metrics){
   for(const [field,title] of coverageFields){
    if(indexed.some(values=>numeric(values.get(canonical(m.key))?.[field])))coverage.push({key:canonical(m.key),field,label:label(m)+' · '+title});
   }
  }
  const rows=[['视频','源文件','任务','培养槽','线虫','总帧数','有效姿态帧',...metrics.map(columnTitle),...coverage.map(c=>c.label)]];
  for(const [index,worm] of data.worms.entries()){
   const cell=(key,field)=>{const value=indexed[index].get(key)?.[field];return numeric(value)?Number(value):'';};
   rows.push([data.video_name,data.video_path,data.sample,data.chamber_id,worm.worm_id,worm.frames,worm.valid_frames,
    ...metrics.map(m=>cell(canonical(m.key),'value')),...coverage.map(c=>cell(c.key,c.field))]);
  }
  return encodeRows(rows);
 }
 function groupCsv(items,reports){
  const metrics=new Map(),records=[];
  const key=m=>JSON.stringify([canonical(m.key),m.unit||'']);
  const states={complete:'已完成',running:'处理中',pending:'待处理',failed:'失败',cancelled:'已中断',removed:'已移出'};
  const measurements={measured:'实测',candidate:'候选',estimate:'估算',missing:'缺测'};
  for(const item of items){
   const report=reports[item.sample];
   for(const worm of report?.worms?.length?report.worms:[null]){
    const values=new Map();
    for(const metric of worm?.metrics||[]){
     const id=key(metric);
     values.set(id,metric);
     if(!metrics.has(id))metrics.set(id,{title:columnTitle(metric),fields:new Set()});
     const {fields}=metrics.get(id);
     for(const [field] of coverageFields)if(metric.coverage_fields?.includes(field)||numeric(metric[field]))fields.add(field);
    }
    records.push({item,report,worm,values});
   }
  }
  // Append the observation columns after all existing values. Mixed units stay separate.
  const extra=[];
  for(const [id,{title,fields}] of metrics){
   for(const [field,suffix] of coverageFields)if(fields.has(field))extra.push({id,field,title:title+' · '+suffix});
   extra.push({id,field:'status',title:title+' · 测量状态'});
  }
  const rows=[['视频','源文件','培养槽','任务','状态','说明','线虫','总帧数','有效姿态帧',
   ...Array.from(metrics.values(),m=>m.title),...extra.map(c=>c.title)]];
  for(const {item,report,worm,values} of records){
   rows.push([item.video_name,item.video_path,item.chamber_id,item.sample,states[item.status]||item.status,item.error||report?.error,
    worm?.worm_id,worm?.frames,worm?.valid_frames,...Array.from(metrics.keys(),id=>values.get(id)?.value),
    ...extra.map(({id,field})=>{
     const metric=values.get(id);
     if(!metric||metric.recorded===false)return '未记录';
     if(field==='status')return measurements[metric.status]||'未记录';
     return numeric(metric[field])?Number(metric[field]):'未记录';
    })]);
  }
  return encodeRows(rows);
 }
 function download(csv,name){
  const url=URL.createObjectURL(new Blob(['\ufeff'+csv],{type:'text/csv;charset=utf-8'})),link=document.createElement('a');
  link.href=url;link.download=name+'.csv';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
 }
 function series(timeline,worm,key){
  if(!timeline?.frames||!numeric(timeline.fps)||timeline.fps<=0)return [];
  return timeline.frames.map((rows,index)=>{const value=rows.find(row=>row.worm_id===worm)?.[key];return {time:index/timeline.fps,value:numeric(value)?Number(value):null};});
 }
 function runs(series){const out=[];let run=[];for(const point of series){if(point.value===null){if(run.length)out.push(run);run=[];}else run.push(point);}if(run.length)out.push(run);return out;}
 return {display,coreKeys,canonical,label,number,numeric,find,core,detail,columns,csv,groupCsv,download,series,runs};
})();
if(typeof module!=='undefined'&&module.exports)module.exports=SummaryMetrics;

const renderPhenotypes=(()=>{
 if(typeof document==='undefined')return ()=>{};
 const el=id=>document.getElementById(id);
 const add=(parent,tag,className,text)=>{const node=document.createElement(tag);node.className=className;node.textContent=text;parent.append(node);return node;};
 const {label,number,numeric,canonical}=SummaryMetrics;
 let current=null,selected=null,signature='',sample='',timeline=null;
 function showDetail(metric,worm){
  const d=SummaryMetrics.detail(metric,worm);
  el('metric-detail-title').textContent=d.name;el('metric-detail-value').textContent=d.value+(d.unit?' '+d.unit:'');
  el('metric-detail-note').textContent=d.note;el('metric-detail-definition').textContent=d.definition;el('metric-detail-coverage').textContent=d.coverage;
  if(!el('metric-detail-dialog').open)el('metric-detail-dialog').showModal();
 }
 function metricButton(parent,metric,worm,valueOnly=false){
  const detail=SummaryMetrics.detail(metric,worm);
  const button=add(parent,'button',valueOnly?'summary-missing':'summary-metric-name',valueOnly?'—':label(metric));
  button.type='button';button.title=[detail.definition,detail.note,detail.coverage].filter(Boolean).join('\n');
  button.setAttribute('aria-label',`${label(metric)}：${detail.value}${detail.unit}，查看详情`);button.onclick=()=>showDetail(metric,worm);return detail;
 }
 function metricValue(parent,metric,worm){
  const shown=SummaryMetrics.display(metric);
  if(!numeric(metric.value))metricButton(parent,metric,worm,true);else add(parent,'strong','summary-value',shown.value);
  if(shown.unit)add(parent,'span','summary-unit',shown.unit);
 }
 function select(id,sync=true){
  if(!current?.worms.some(w=>w.worm_id===Number(id)))return;
  selected=Number(id);draw();window.StudioResults?.updateReviewAction();const picker=el('result-worm');
  if(sync&&picker&&!picker.disabled&&Number(picker.value)!==selected){picker.value=selected;picker.dispatchEvent(new Event('change',{bubbles:true}));}
 }
 function comparison(){
  const panel=el('summary-comparison');panel.hidden=current.worms.length<2;
  const table=el('summary-comparison-table');table.replaceChildren();if(panel.hidden)return;
  const keys=[...SummaryMetrics.coreKeys,'median_area_um2','path_length_um'];
  const metrics=keys.map(key=>current.worms.map(w=>SummaryMetrics.find(w,key)).find(Boolean)).filter(Boolean);
  const header=add(add(table,'thead','',''),'tr','','');add(header,'th','','线虫');for(const metric of metrics)add(header,'th','',label(metric)+(metric.unit?` (${metric.unit})`:''));
  const body=add(table,'tbody','','');
  for(const worm of current.worms){
   const row=add(body,'tr',worm.worm_id===selected?'is-selected':'','');const cell=add(row,'th','',''),button=add(cell,'button','summary-metric-name','线虫 '+number(worm.worm_id,0));button.type='button';button.onclick=()=>select(worm.worm_id);
   for(const metric of metrics){const item=SummaryMetrics.find(worm,canonical(metric.key));add(row,'td','',item?SummaryMetrics.display(item).value:'—');}
  }
 }
 function draw(){
  const worm=current.worms.find(w=>w.worm_id===selected)||current.worms[0];selected=worm.worm_id;
  const picker=el('phenotype-worms');picker.replaceChildren();picker.hidden=current.worms.length<2;
  if(!picker.hidden){const caption=add(picker,'label','','当前线虫 '),selectNode=add(caption,'select','','');selectNode.setAttribute('aria-label','切换线虫');for(const item of current.worms){const option=add(selectNode,'option','','线虫 '+number(item.worm_id,0));option.value=item.worm_id;}selectNode.value=selected;selectNode.onchange=()=>select(selectNode.value);}
  const duration=numeric(current.fps)&&current.fps>0&&numeric(worm.frames)?` · ${number(worm.frames/current.fps,2)} 秒`:'';
  el('phenotype-context').textContent=`${current.video_name||'整段视频'}${duration}${current.chamber_id!=null?' · 培养槽 '+current.chamber_id:''} · 线虫 ${number(worm.worm_id,0)}`;
  if(numeric(worm.valid_frames)&&numeric(worm.frames))el('phenotype-context').textContent+=' · 有效姿态 '+number(worm.valid_frames,0)+' / '+number(worm.frames,0)+' 帧';
  if(current.measurement_mode==='pixels')el('phenotype-context').textContent+=' · 像素单位';
  else if(numeric(current.scale_um_per_px))el('phenotype-context').textContent+=' · '+number(current.scale_um_per_px,5)+' μm/px'+(current.calibration_source?'（'+current.calibration_source+'）':'');
  el('phenotype-context').title=`共 ${number(worm.frames,0)} 帧；有效姿态 ${number(worm.valid_frames,0)} 帧；有效掩膜 ${number(worm.mask_valid_frames,0)} 帧`;
  el('summary-core').replaceChildren();
  for(const metric of SummaryMetrics.core(worm)){
   const card=add(el('summary-core'),'article','summary-core-card','');
   const detail=metricButton(card,metric,worm);
   metricValue(add(card,'div','summary-core-value',''),metric,worm);
   add(card,'small','summary-core-coverage',detail.coverage);
  }
  const common=['median_area_um2','median_length_width_ratio','path_length_um','moving_duration_s','stationary_duration_s'];
  for(const group of ['growth','motion']){
   el(group+'-metrics').replaceChildren();
   el(group+'-extra').replaceChildren();
   el(group+'-more').hidden=true;
  }
  const ordered=common.flatMap(key=>worm.metrics.filter(m=>canonical(m.key)===key));
  ordered.push(...worm.metrics.filter(m=>!common.includes(canonical(m.key))&&!SummaryMetrics.coreKeys.includes(canonical(m.key))));
  for(const metric of ordered){
   const group=metric.group==='growth'?'growth':'motion';
   const extra=!common.includes(canonical(metric.key));
   if(extra)el(group+'-more').hidden=false;
   const row=add(el(group+(extra?'-extra':'-metrics')),'tr','','');const name=add(row,'th','','');name.setAttribute('scope','row');metricButton(name,metric,worm);const value=add(row,'td','','');metricValue(value,metric,worm);}
  comparison();drawTrend();
 }
 function drawTrend(){
  if(!current||!el('summary-trends').open)return;
  const pixel=current.measurement_mode==='pixels',kind=el('summary-trend-metric').value||'length';
  const spec={length:['length_'+(pixel?'px':'um'),'体长',pixel?'px':'μm'],speed:['speed_'+(pixel?'px':'um')+'_s','运动速度',pixel?'px/s':'μm/s'],midbody_width:['midbody_width_'+(pixel?'px':'um'),'中部体宽',pixel?'px':'μm'],width:['mean_width_'+(pixel?'px':'um'),'平均体宽',pixel?'px':'μm']}[kind];
  const points=SummaryMetrics.series(timeline,selected,spec[0]),valid=points.filter(p=>p.value!==null),chart=el('summary-trend-chart');chart.replaceChildren();
  if(!points.length){el('summary-trend-note').textContent='正在读取逐帧指标…';return;}
  let min=valid.length?Infinity:0,max=valid.length?-Infinity:1;for(const point of valid){min=Math.min(min,point.value);max=Math.max(max,point.value);}const nonnegative=min>=0,padding=Math.max((max-min)*.12,Math.abs(max)*.03,1e-6);min-=padding;max+=padding;if(kind==='speed'&&nonnegative)min=0;
  const duration=Math.max(points.at(-1)?.time||0,1/timeline.fps),svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.setAttribute('viewBox','0 0 800 250');svg.setAttribute('role','img');svg.setAttribute('aria-label',spec[1]+'随时间变化');chart.append(svg);
  const shape=(tag,attrs,text)=>{const node=document.createElementNS(svg.namespaceURI,tag);for(const [key,value]of Object.entries(attrs))node.setAttribute(key,value);if(text!==undefined)node.textContent=text;svg.append(node);return node;};
  const x=t=>62+712*t/duration,y=v=>208-174*(v-min)/(max-min);
  const shade=(start,end,color)=>{
   const left=Math.max(62,x((start-.5)/timeline.fps)),right=Math.min(774,x((end+.5)/timeline.fps));
   shape('rect',{x:left,y:34,width:Math.max(1,right-left),height:174,fill:color});
  };
  for(const task of (timeline.review_plan || current.review_plan)?.intervals || [])
   if(task.worm_id===selected)shade(task.start,task.end,'#fbefd8');
  for(let i=0;i<points.length;i++)if(points[i].value===null){
   const start=i;while(i+1<points.length && points[i+1].value===null)i++;
   shade(start,i,'#e8ecee');
  }
  for(let i=0;i<4;i++){const value=min+(max-min)*i/3,yy=y(value);shape('line',{x1:62,x2:774,y1:yy,y2:yy,stroke:'#e5ebe7'});shape('text',{x:52,y:yy+4,'text-anchor':'end',fill:'#75847c','font-size':11},number(value,2));}
  for(let i=0;i<5;i++)shape('text',{x:x(duration*i/4),y:230,'text-anchor':'middle',fill:'#75847c','font-size':11},number(duration*i/4,2));
  shape('text',{x:62,y:18,fill:'#52695c','font-size':12},spec[1]+' ('+spec[2]+')');shape('text',{x:774,y:246,'text-anchor':'end',fill:'#75847c','font-size':11},'时间 (s)');
  const segments=SummaryMetrics.runs(points);
  if(points.length<=1500){
   for(const run of segments){
    if(run.length===1)shape('circle',{cx:x(run[0].time),cy:y(run[0].value),r:2,fill:'#39755b'});
    else shape('polyline',{points:run.map(p=>x(p.time)+','+y(p.value)).join(' '),fill:'none',stroke:'#39755b','stroke-width':2});
   }
  }else{
   const path=[];
   for(const run of segments){
    if(run.length===1){path.push('M'+x(run[0].time)+','+y(run[0].value)+'h0.1');continue;}
    // Keep extrema and endpoints of each screen column, in temporal order.
    for(let i=0;i<run.length;){
     const first=i,column=Math.floor(x(run[i].time));let low=i,high=i;
     while(++i<run.length && Math.floor(x(run[i].time))===column){
      if(run[i].value<run[low].value)low=i;
      if(run[i].value>run[high].value)high=i;
     }
     for(const j of [...new Set([first,low,high,i-1])].sort((a,b)=>a-b)){
      path.push((j===0?'M':'L')+x(run[j].time).toFixed(2)+','+y(run[j].value).toFixed(2));
     }
    }
   }
   shape('path',{d:path.join(' '),fill:'none',stroke:'#39755b','stroke-width':2,'stroke-linecap':'round'});
  }
  const note=`显示线虫 ${selected} 的${spec[1]}；浅黄为待复核段，灰色为缺失段。点击可查看对应帧。`;el('summary-trend-note').textContent=note;
  const line=shape('line',{y1:34,y2:208,stroke:'#395d50',visibility:'hidden'});
  const frameAt=event=>{
   const local=new DOMPoint(event.clientX,event.clientY).matrixTransform(svg.getScreenCTM().inverse());
   return Math.max(0,Math.min(points.length-1,Math.round((local.x-62)/712*duration*timeline.fps)));
  };
  svg.onpointermove=event=>{
   const frame=frameAt(event),point=points[frame],xx=x(point.time);
   line.setAttribute('x1',xx);line.setAttribute('x2',xx);line.setAttribute('visibility','visible');
   el('summary-trend-note').textContent=`第 ${frame} 帧 · ${number(point.time,3)} s · ${spec[1]} ${point.value===null?'缺失':number(point.value)+' '+spec[2]}`;
  };
  svg.onpointerleave=()=>{line.setAttribute('visibility','hidden');el('summary-trend-note').textContent=note;};
  svg.onclick=event=>window.StudioResults.openFrame(selected,frameAt(event));
 }
 const render=(data,run)=>{
  el('summary-export-all').hidden=!(data?.worms?.length>1);
  const present=!!data?.worms?.length;el('phenotype-panel').hidden=!present;el('summary-empty').hidden=present;el('summary-export').disabled=!present;
  el('summary-trends').hidden=!present;
  if(!present){current=null;timeline=null;signature='';return;}const key=JSON.stringify([run,data]);if(key===signature)return;if(sample!==run)timeline=null;
  sample=run;signature=key;current=data;if(!data.worms.some(w=>w.worm_id===selected))selected=data.worms[0].worm_id;draw();
 };
 render.selected=()=>selected;render.select=(id,sync=false)=>{if(Number(id)!==selected)select(id,sync);};render.setTimeline=data=>{timeline=data;drawTrend();};
 el('metric-detail-close').onclick=()=>el('metric-detail-dialog').close();el('summary-trends').addEventListener('toggle',drawTrend);el('summary-trend-metric').onchange=drawTrend;
 function exportSummary(all){
  if(!current)return;
  const original=current,run=sample,id=selected;
  window.StudioResults.exportMetrics({
   samples:new Set([run]),wormId:all?null:id,label:all?'全部线虫':'线虫 '+id,
   download:results=>{
    const report=results.get(run)||original;
    const data=all?report:{...report,worms:report.worms.filter(w=>w.worm_id===id)};
    SummaryMetrics.download(SummaryMetrics.csv(data),(report.sample||run||'WormStudio')+(all?'_全部线虫指标':'_线虫'+id+'_指标'));
   }
  });
 }
 el('summary-export').onclick=()=>exportSummary(false);
 el('summary-export-all').onclick=()=>exportSummary(true);
 return render;
})();
