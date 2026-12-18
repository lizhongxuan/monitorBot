export interface Question {
  question:string;
  options:{label:string; description?:string}[];
  multiSelect:boolean;
  optional:boolean;
  custom:boolean;
}

const record=(x:unknown):x is Record<string,unknown>=>!!x && typeof x==="object" && !Array.isArray(x);
const text=(v:unknown,n:number)=>typeof v==="string" && v.trim() && !v.includes("\0") && v.length<=n ? v.trim() : undefined;

export function questionSet(value:unknown):Question[]|undefined {
  if(!record(value)||value.version!==1||!Array.isArray(value.questions)||!value.questions.length||value.questions.length>6)return;
  const result:Question[]=[];
  for(const q of value.questions){
    if(!record(q)||!Array.isArray(q.options)||q.options.length>12)return;
    const question=text(q.question,8000);
    if(!question || ["custom","multiSelect","optional"].some(k=>k in q && typeof q[k]!=="boolean"))return;
    const options:Question["options"]=[];
    for(const item of q.options){
      if(!record(item))return;
      const label=text(item.label,120),description=text(item.description,400);
      if(!label || options.some(o=>o.label===label))return;
      options.push({label,...(description?{description}:{})});
    }
    if(!options.length && q.custom===false)return;
    result.push({question,options,custom:q.custom!==false,optional:q.optional===true,multiSelect:q.multiSelect===true});
  }
  return result;
}

// Keep one request id and one answer for the entire card. Never trust client-supplied labels or question text.
export function answerSet(questions:Question[],message:string):string|undefined {
  let rows:unknown;
  try {rows=JSON.parse(message);}catch{return;}
  if(!Array.isArray(rows)||rows.length!==questions.length)return;
  const pairs:string[][]=[];
  for(const [i,q] of questions.entries()){
    const row=rows[i];
    if(!Array.isArray(row) || (!q.optional&&!row.length) || row.length>(q.multiSelect?13:1))return;
    const choices=row.map(v=>text(v,2000));
    if(choices.some(v=>!v)||new Set(choices).size!==choices.length)return;
    if(choices.filter(v=>!q.options.some(o=>o.label===v)).length>(q.custom?1:0))return;
    if(choices.length)pairs.push([q.question,choices.join(", ")]);
  }
  if(!pairs.length)return;
  // OpenMausBot's formatQuestionAnswers wire format. Multiline values cannot inject Q/A boundaries.
  const output=pairs.some(p=>p.some(v=>/[\r\n]/.test(v))) ? "Answers (JSON):\n"+JSON.stringify(pairs)
    :pairs.map(([q,a])=>"Q: "+q+"\nA: "+a).join("\n\n");
  return "The user answered your questions.\n\n"+output;
}
