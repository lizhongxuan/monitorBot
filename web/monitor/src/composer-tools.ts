import type { ChatAttachment } from "./chat-contract";

// Prepare a local preview. No network activity until the user submits.
export function prepareAttachment(file:File) {
  if (!file.size || file.size>8*1024*1024) throw new Error("请选择非空且不超过 8 MB 的文件。");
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
