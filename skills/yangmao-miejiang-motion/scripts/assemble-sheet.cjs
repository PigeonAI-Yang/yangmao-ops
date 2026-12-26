const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {execFileSync}=require('node:child_process');

const [input,output,counts='12,4,7,10',anchor]=process.argv.slice(2);
assert(input&&output&&(!anchor||['--lock-feet','--lock-hem'].includes(anchor)),
    'Usage: node assemble-sheet.cjs SHEET.png DRAFT_FOLDER [12,4,7,10] [--lock-feet|--lock-hem]');
const holds=counts.split(',').map(Number);
assert(holds.length===4&&holds.every(n=>Number.isInteger(n)&&n>=1&&n<=60),'Expected four positive pose hold counts');
const maxBuffer=256*1024*1024;
const run=(command,args)=>execFileSync(command,args,{windowsHide:true,stdio:['ignore','pipe','inherit'],maxBuffer});
const ff=(...args)=>run('ffmpeg',['-v','error',...args]);
const probe=file=>JSON.parse(run('ffprobe',['-v','error','-show_streams','-of','json',file]).toString()).streams;
const [sheet]=probe(input);
assert(sheet.codec_name==='png'&&['rgba','rgba64be','ya8','ya16be'].includes(sheet.pix_fmt),'Expected a PNG sheet with real alpha');
const w=Math.floor(sheet.width/2),h=Math.floor(sheet.height/2);
assert(w>=350&&h>=350,'Pose cells are too small');
const margin=anchor?32:12;
const dims=[w,h].map(n=>2*Math.ceil(n/2)+2*margin);
const out=path.resolve(output);
assert(!fs.existsSync(out),'Output exists; select a new draft folder');
const pixels=ff('-i',input,'-frames:v','1','-vf','format=rgba,alphaextract','-pix_fmt','gray','-f','rawvideo','pipe:1');
const bounds=[];
const bases=[];
for(let j=0;j<4;j++){
    const x0=j%2*w,y0=Math.floor(j/2)*h;
    let a=w,b=h,c=-1,d=-1,solid=0,clear=0;
    for(let y=0;y<h;y++)for(let x=0;x<w;x++){
        const n=pixels[(y+y0)*sheet.width+x+x0];
        if(n===0)clear++;
        if(n<128)continue;
        a=Math.min(x,a);b=Math.min(y,b);c=Math.max(x,c);d=Math.max(y,d);solid++;
    }
    assert(solid>w*h*.12&&clear>w*h*.10,`Cell ${j+1} lacks usable drawing or transparent background`);
    assert(a>1&&b>1&&c<w-2&&d<h-2,`Cell ${j+1} artwork touches the cut line`);
    bounds.push([a,b,c,d]);
    if(anchor){
        let left=w,right=-1;
        for(let y=d-Math.round((d-b)*.085);y<=d;y++)for(let x=a;x<=c;x++){
            if(pixels[(y+y0)*sheet.width+x+x0]<128)continue;
            left=Math.min(left,x);right=Math.max(right,x);
        }
        bases.push([Math.round((left+right)/2),d]);
    }
}
const offsets=bounds.map(()=>[0,0]);
if(anchor){
    const center=[0,1].map(i=>Math.round(bases.reduce((total,p)=>total+p[i],0)/bases.length));
    for(let j=0;j<bases.length;j++){
        offsets[j]=center.map((n,i)=>n-bases[j][i]);
        assert(offsets[j].every(n=>Math.abs(n)<margin-4),'Anchor position varies too far for local alignment');
    }
}
fs.mkdirSync(path.join(out,'keyframes'),{recursive:true});
const poses=path.join(out,'pose-sheet.png');
fs.copyFileSync(input,poses,fs.constants.COPYFILE_EXCL);
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'ym-pose-sequence-'));
const staged=[];
try{
    let total=0;
    for(let j=0;j<4;j++){
        const file=path.join(out,'keyframes',`0${j+1}.png`);
        const [x,y]=offsets[j].map(n=>n+margin);
        ff('-n','-i',poses,'-vf',`format=rgba,crop=${w}:${h}:${j%2*w}:${Math.floor(j/2)*h}:exact=1,pad=${dims.join(':')}:${x}:${y}:color=black@0`,
            '-frames:v','1',file);
        for(let k=0;k<holds[j];k++){
            const target=path.join(temp,`frame-${String(total++).padStart(4,'0')}.png`);
            fs.copyFileSync(file,target);staged.push(target);
        }
    }
    const mov=path.join(out,'alpha.mov');
    ff('-n','-framerate','30','-start_number','0','-i',path.join(temp,'frame-%04d.png'),'-vf','scale=out_color_matrix=bt709',
        '-c:v','prores_ks','-profile:v','4444','-alpha_bits','16','-pix_fmt','yuva444p10le','-colorspace','bt709','-color_primaries','bt709','-an','-movflags','+faststart',mov);
    const tracks=probe(mov);const [video]=tracks;
    assert(tracks.length===1&&video.codec_name==='prores'&&video.profile==='4444'&&video.pix_fmt.startsWith('yuva')&&
        Number(video.nb_frames)===total&&video.width===dims[0]&&video.height===dims[1]&&video.avg_frame_rate==='30/1','Wrong output codec or duration');
    const len=dims[0]*dims[1];
    const alpha=ff('-xerror','-i',mov,'-vf','format=rgba,alphaextract','-pix_fmt','gray','-f','rawvideo','pipe:1');
    assert.equal(alpha.length,len*total,'Cannot decode every alpha frame');
    const hashes=[];
    for(let j=0;j<total;j++){
        const frame=alpha.subarray(j*len,(j+1)*len);
        assert(frame.includes(0)&&frame.some(t=>t>=248)&&frame.subarray(0,dims[0]).every(t=>t===0)&&
            frame.subarray(-dims[0]).every(t=>t===0),'Missing true transparency or frame margin');
        hashes.push(createHash('sha256').update(frame).digest('hex'));
    }
    assert.equal(new Set(hashes).size,4,'Expected four different decoded poses');
    const preview=path.join(out,'light-dark.mp4');
    const s=Math.min(1,448/Math.max(...dims));
    const [pw,ph]=dims.map(n=>2*Math.round(n*s/2));
    const composite=`[0:v]format=rgba,scale=${pw}:${ph},setsar=1,split[l][d];`+
        `color=0xF5F0E6:s=${pw}x${ph}:r=30[light];color=0x232021:s=${pw}x${ph}:r=30[dark];`+
        '[light][l]overlay=shortest=1:alpha=straight:format=rgb[a];[dark][d]overlay=shortest=1:alpha=straight:format=rgb[b];[a][b]hstack';
    ff('-n','-i',mov,'-filter_complex_threads','1','-filter_complex',composite,'-frames:v',String(total),
        '-an','-c:v','libx264','-crf','17','-pix_fmt','yuv420p','-movflags','+faststart',preview);
    ff('-xerror','-i',preview,'-f','null','NUL');
    const starts=holds.reduce((p,n)=>p.concat(p.at(-1)+n),[0]).slice(0,-1);
    ff('-n','-i',preview,'-vf',`select='${starts.map(n=>`eq(n,${n})`).join('+')}',scale=640:-2,tile=2x2`,
        '-frames:v','1','-q:v','3',path.join(out,'poses-review.jpg'));
    const receipt={status:'pending_visual_review',inputSize:[sheet.width,sheet.height],outputSize:dims,fps:30,holds,frames:total,
        frameBoundsAtAlpha128:bounds,anchor:anchor??null,translationByPose:offsets,decodedAlphaFrames:total,distinctDecodedPoses:4,previewDecoded:true};
    fs.writeFileSync(path.join(out,'verification.json'),JSON.stringify(receipt,null,2)+'\n',{flag:'wx'});
    console.log(JSON.stringify(receipt));
}finally{
    for(const file of staged)fs.unlinkSync(file);
    fs.rmdirSync(temp);
}
