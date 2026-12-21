import { MAX_LOCAL_FILES } from "./local-delivery-contract";
import type { ChatAttachment } from "./chat-contract";

const maxBytes = 8 * 1024 * 1024;
const isTable = (file: {name:string}) => /\.(csv|tsv|xlsx|json)$/i.test(file.name);
export const canAddTable = (current: ChatAttachment[]) => current.length < MAX_LOCAL_FILES &&
  current.every(file => !file.savedId && !file.versionId && isTable(file));

export function safeBase64ByteLength(data: string): number {
  if (!data) return 0;
  try {
    return atob(data).length;
  } catch {
    return Math.ceil((data.length * 3) / 4);
  }
}

export async function prepareAttachments(files: File[], current: ChatAttachment[], main: boolean) {
  const count = current.length + files.length;
  if (!files.length) throw new Error("请选择要附加的文件。");
  if (count > 1) {
    if (!main) throw new Error("一次只能附加一个文件。原草稿已保留。");
    if (count > MAX_LOCAL_FILES) throw new Error(`一条消息最多附加 ${MAX_LOCAL_FILES} 个文件。原草稿已保留。`);
    if (!canAddTable(current) || !files.every(isTable))
      throw new Error("多选只支持 CSV、TSV、XLSX 和 JSON。其他格式请一次附加一个。");
    const existing = current.reduce((sum,file) => sum + safeBase64ByteLength(file.data), 0);
    if (files.some(file => !file.size) || files.reduce((sum,file) => sum + file.size, existing) > maxBytes)
      throw new Error("请选择非空文件，合计不超过 8 MB。原草稿已保留。");
  }
  // Validate the entire selection before reading. Never commit a partial selection.
  return [...current, ...await Promise.all(files.map(prepareAttachment))];
}

// Prepare a local preview. No network activity until the user submits.
export function prepareAttachment(file:File) {
  if (!file.size || file.size>maxBytes) throw new Error("请选择非空且不超过 8 MB 的文件。");
  return new Promise<ChatAttachment>((resolve,reject)=>{
    const reader=new FileReader();
    reader.onerror=()=>reject(new Error("文件读取失败，请重新选择。"));
    reader.onload=()=>resolve({
      name:file.name,mime:file.type || "application/octet-stream",
      data:String(reader.result).split(",")[1]!,
    });
    reader.readAsDataURL(file);
  });
}

export async function captureFrame() {
  if (!navigator.mediaDevices?.getDisplayMedia) throw new Error("此浏览器不支持截屏，请用「附加文件」选择截图。");
  const stream=await navigator.mediaDevices.getDisplayMedia({video:true,audio:false});
  const video=document.createElement("video");
  try {
    video.muted=true;
    video.srcObject=stream;
    await video.play();
    const canvas=document.createElement("canvas");
    const ratio=Math.min(1,2560/Math.max(video.videoWidth,video.videoHeight));
    canvas.width=Math.round(video.videoWidth*ratio);
    canvas.height=Math.round(video.videoHeight*ratio);
    const ctx=canvas.getContext("2d");
    if(!ctx || !canvas.width || !canvas.height) throw new Error("无法截取当前画面。");
    ctx.drawImage(video,0,0,canvas.width,canvas.height);
    const data=canvas.toDataURL("image/jpeg",.92).split(",")[1]!;
    return {name:"屏幕截图.jpg",mime:"image/jpeg",data};
  } finally {
    for(const track of stream.getTracks())track.stop();
    video.srcObject=null;
  }
}
