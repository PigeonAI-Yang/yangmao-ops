const fs=require('node:fs');
const path=require('node:path');
const {spawn,execFileSync}=require('node:child_process');
const {once}=require('node:events');
const {createHash}=require('node:crypto');
const {presets,pose}=require('./presets.cjs');

const root=path.resolve(__dirname,'../../..');
const approved=path.join(root,'brand/miejiang/approved');
const drafts=path.join(root,'brand/miejiang/drafts/motion');
const rig=path.join(root,'video/previews/miejiang-surprise-rig-v2/rig.js');
const order=['eyeLeft','eyeRight','gesture','head','body'];
const slug=/^[a-z0-9][a-z0-9-]{0,63}$/;
const fps=30;
const even=n=>Math.max(2,2*Math.round(n/2));
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const run=(cmd,args)=>execFileSync(cmd,args,{windowsHide:true,encoding:'utf8',stdio:['ignore','pipe','inherit']});
function check(ok,message) { if (!ok) throw Error(message); }

function readJobs(args) {
    const options={};
    for (let i=0;i<args.length;i++) {
        const op=args[i];
        check(['--jobs','--batch','--only','--check'].includes(op) && !Object.hasOwn(options,op),'Unknown or repeated option: '+op);
        options[op]=op==='--check'||args[++i];
        check(options[op]&& !String(options[op]).startsWith('--'),'Missing value: '+op);
    }
    check(options['--jobs']&&(options['--check']||slug.test(options['--batch']||'')),
        'Usage: node batch.cjs --jobs FILE [--only ID] (--check | --batch SLUG)');
    const {jobs}=JSON.parse(fs.readFileSync(options['--jobs'],'utf8').replace(/^\uFEFF/,''));
    check(Array.isArray(jobs)&&jobs.length>0,'Expected a nonempty jobs array');
    const selected=options['--only']?jobs.filter(j=>j?.id===options['--only']):jobs;
    const ids=new Set();
    check(selected.length>0,'No job matches --only');
    for (const job of selected) {
        check(job && typeof job.id==='string' && slug.test(job.id) && !ids.has(job.id),'Invalid or duplicate job id');
        ids.add(job.id);
        const {id,source,preset,regions,strength=1,duration=1.2}=job;
        check(Object.hasOwn(presets,preset),`${id}: unknown preset ${preset}`);
        check(Number.isFinite(duration)&&duration>=.6&&duration<=3 && Number.isFinite(strength)&&strength>=.25&&strength<=1.5,
            `${id}: duration must be .6–3 seconds and strength .25–1.5`);
        check(typeof source==='string'&&source.toLowerCase().endsWith('.png'),`${id}: expected a PNG source path`);
        const sourceFile=fs.realpathSync(path.resolve(root,source));
        const relative=path.relative(fs.realpathSync(approved),sourceFile);
        check(relative && relative!=='..' && !relative.startsWith('..'+path.sep) && !path.isAbsolute(relative),
            `${id}: source must be inside brand/miejiang/approved`);
        check(regions&&typeof regions==='object'&&!Array.isArray(regions),`${id}: expected regions`);
        for (const [name,r] of Object.entries(regions)) {
            check(order.includes(name)&&Array.isArray(r)&&[4,6].includes(r.length)&&r.every(v=>Number.isFinite(v)&&v>=0&&v<=1)&&r[2]>=.015&&r[3]>=.015,
                `${id}: ${name} must be [cx,cy,rx,ry] or [cx,cy,rx,ry,px,py] with normalized coordinates`);
        }
        check(regions.body,`${id}: mark a body region to connect the reaction to the upper body`);
        for (const name of ['head','gesture']) {
            if (presets[preset][name]) check(regions[name],`${id}: ${preset} requires ${name}`);
        }
        job.sourceFile=sourceFile;
        job.strength=strength;
        job.frames=Math.round(duration*fps);
        job.regions=Object.fromEntries(order.map(name=>[name,regions[name]??null]));
    }
    return {jobs:selected,checkOnly:options['--check'],batch:options['--batch']};
}

async function encode(page,job,mov) {
    const child=spawn('ffmpeg',['-v','error','-nostdin','-n','-f','image2pipe','-framerate',String(fps),
        '-c:v','png','-i','pipe:0','-vf','scale=out_color_matrix=bt709','-c:v','prores_ks',
        '-profile:v','4444','-alpha_bits','16','-pix_fmt','yuva444p10le','-colorspace','bt709',
        '-color_primaries','bt709','-movflags','+faststart',mov],{windowsHide:true,stdio:['pipe','ignore','inherit']});
    const done=once(child,'close');
    let pipeError;
    child.stdin.on('error',error=>{pipeError=error;});
    try {
        for (let n=0;n<job.frames;n++) {
            const frame=pose(job.preset,job.regions,n/(job.frames-1),job.strength);
            const png=await page.evaluate(values=>window.capture(values),frame);
            if (pipeError) throw pipeError;
            if (!child.stdin.write(Buffer.from(png,'base64'))) {
                await Promise.race([once(child.stdin,'drain'),done.then(()=>{throw Error('Encoder stopped');})]);
            }
        }
        child.stdin.end();
        check((await done)[0]===0,job.id+': MOV encode failed');
    } finally {
        if (child.exitCode===null) child.kill();
    }
}

async function verifyAlpha(mov,frames,w,h) {
    const data=JSON.parse(run('ffprobe',['-v','error','-show_streams','-of','json',mov]));
    const [v]=data.streams;
    check(data.streams.length===1&&v.codec_name==='prores'&&v.profile==='4444'&&v.pix_fmt.startsWith('yuva')&&v.avg_frame_rate==='30/1'&&
        Number(v.nb_frames)===frames&&v.width===w&&v.height===h,'Unexpected MOV stream metadata');
    const child=spawn('ffmpeg',['-v','error','-xerror','-i',mov,'-vf','format=rgba,alphaextract','-pix_fmt','gray','-f','rawvideo','pipe:1'],
        {windowsHide:true,stdio:['ignore','pipe','inherit']});
    const done=once(child,'close');
    const alpha=Buffer.alloc(w*h);
    let filled=0,count=0,minClear=alpha.length,minSoft=alpha.length;
    try {
        for await (const chunk of child.stdout) {
            for (let from=0;from<chunk.length;) {
                const copy=Math.min(chunk.length-from,alpha.length-filled);
                chunk.copy(alpha,filled,from,from+copy);from+=copy;filled+=copy;
                if (filled!==alpha.length) continue;
                let clear=0,visible=0,soft=0;
                for (const a of alpha) { if (a===0) clear++; else if (a>=248) visible++; else soft++; }
                check(clear>0&&visible>0&&soft>0,`Frame ${count} lacks clear background, opaque subject or soft edges`);
                const bleeding=alpha.subarray(0,w).some(a=>a!==0)||alpha.subarray(-w).some(a=>a!==0);
                check(!bleeding,`Frame ${count} touches the top or bottom edge`);
                for (let y=0;y<h;y++) check(alpha[y*w]===0&&alpha[y*w+w-1]===0,`Frame ${count} touches a side edge`);
                minClear=Math.min(minClear,clear);minSoft=Math.min(minSoft,soft);
                count++;filled=0;
            }
        }
        check((await done)[0]===0&&filled===0&&count===frames,'Alpha decode did not cover the full clip');
        return {frames:count,width:w,height:h,fps,pixelFormat:v.pix_fmt,minClear,minSoft};
    } finally {
        if (child.exitCode===null) child.kill();
    }
}

function makeReview(mov,preview,{width,height,frames}) {
    const ratio=Math.min(1,540/Math.max(width,height)),w=even(width*ratio),h=even(height*ratio);
    const filters=`[0:v]format=rgba,scale=${w}:${h},split=2[l][d];`+
        `color=0xF5F0E6:s=${w}x${h}:r=${fps}[light];color=0x232021:s=${w}x${h}:r=${fps}[dark];`+
        '[light][l]overlay=shortest=1:alpha=straight:format=rgb[a];[dark][d]overlay=shortest=1:alpha=straight:format=rgb[b];[a][b]hstack';
    run('ffmpeg',['-v','error','-nostdin','-n','-i',mov,'-filter_complex',filters,'-frames:v',String(frames),
        '-an','-c:v','libx264','-pix_fmt','yuv420p','-movflags','+faststart',preview]);
}

async function main() {
    const {jobs,checkOnly,batch}=readJobs(process.argv.slice(2));
    if (checkOnly) {console.log(jobs.map(j=>`${j.id}: ${j.preset}, ${j.frames} frames`).join('\n'));return;}
    const dir=path.join(drafts,batch);
    for (const job of jobs) {
        check(!fs.existsSync(path.join(dir,job.id)),`${job.id}: output exists; use a new batch name for a revision`);
    }
    const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
    const browser=await chromium.launch({executablePath:process.env.CHROME_PATH,
        args:['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
    const failures=[];
    try {
        for (const job of jobs) {
            const folder=path.join(dir,job.id);
            const page=await browser.newPage();
            try {
                await page.addScriptTag({path:rig});
                const bytes=fs.readFileSync(job.sourceFile);
                const regions=Object.values(job.regions).map(r=>r?(r.length===6?r:[...r,...r.slice(0,2)]):[.5,.5,.1,.1,.5,.5]);
                const [w,h]=await page.evaluate(async ({data,regions})=>{
                    const image=new Image();image.src='data:image/png;base64,'+data;await image.decode();
                    const canvas=document.createElement('canvas');
                    const padding=Math.ceil(.085*Math.max(image.width,image.height));
                    [canvas.width,canvas.height]=[image.width,image.height].map(n=>2*Math.ceil(n/2)+2*padding);
                    const draw=makeRig(canvas,image,false,[canvas.width,canvas.height],regions);
                    window.capture=values=>{draw(values);return canvas.toDataURL('image/png').split(',')[1];};
                    return [canvas.width,canvas.height];
                },{data:bytes.toString('base64'),regions});
                fs.mkdirSync(dir,{recursive:true});
                fs.mkdirSync(folder);
                const mov=path.join(folder,job.id+'-alpha.mov');
                await encode(page,job,mov);
                const alpha=await verifyAlpha(mov,job.frames,w,h);
                makeReview(mov,path.join(folder,'light-dark.mp4'),alpha);
                const {sourceFile,...recipe}=job;
                fs.writeFileSync(path.join(folder,'review.json'),JSON.stringify({status:'pending_visual_review',recipe,
                    sourceSha256:digest(bytes),alpha},null,2)+'\n',{flag:'wx'});
                console.log(`${job.id}: ${alpha.frames} alpha frames checked; ${folder}`);
            } catch (error) {
                failures.push(job.id);
                console.error(`${job.id}: ${error.message}`);
            } finally {await page.close();}
        }
    } finally {await browser.close();}
    check(failures.length===0,'Failed jobs: '+failures.join(', '));
}

main().catch(error=>{console.error(error.message);process.exitCode=1;});
