const rest=[0,0,0,0];
const ease=(a,b,t)=>a.map((v,i)=>v+(b[i]-v)*t*t*(3-2*t));

const blink=[[0,...rest],[.58,...rest],[.65,0,0,0,-.53],[.74,...rest],[1,...rest]];
const presets={
    acknowledge:{
        body:[[0,...rest],[.33,0,.016,0,0],[.57,0,-.003,0,0],[1,...rest]],
        head:[[0,...rest],[.42,0,.029,1.3,-.035],[.66,0,-.007,-.4,0],[1,...rest]],
    },
    deal:{
        body:[[0,...rest],[.15,0,.009,0,0],[.32,0,-.016,-.8,0],[.66,0,.003,0,0],[1,...rest]],
        head:[[0,...rest],[.38,0,-.012,-2,0],[1,...rest]],
        gesture:[[0,...rest],[.22,...rest],[.40,.006,-.022,6,0],[.62,-.003,-.015,-4,0],[.80,0,-.008,2,0],[1,...rest]],
    },
    approve:{
        body:[[0,...rest],[.36,0,-.011,0,0],[1,...rest]],
        gesture:[[0,...rest],[.27,...rest],[.47,0,-.025,4,0],[.68,0,-.009,-1,0],[1,...rest]],
    },
    think:{
        body:[[0,...rest],[.58,.006,-.004,0,0],[1,.005,-.003,0,0]],
        head:[[0,...rest],[.18,...rest],[.60,.009,.006,-3.5,0],[1,.006,.005,-2.5,0]],
        eyeLeft:blink,eyeRight:blink,
    },
    caution:{
        body:[[0,...rest],[.23,0,-.016,0,0],[.55,0,.002,0,0],[1,...rest]],
        head:[[0,...rest],[.32,-.007,-.013,-1.6,0],[1,...rest]],
        gesture:[[0,...rest],[.17,...rest],[.36,0,-.021,5,0],[.54,0,-.013,-2,0],[1,...rest]],
    },
    surprise:{
        body:[[0,...rest],[.16,0,.006,0,0],[.32,.016,-.026,2,0],[.56,.008,-.012,1,0],[1,.007,-.009,1,0]],
        head:[[0,...rest],[.33,.006,-.011,1.2,.025],[1,...rest]],
        gesture:[[0,...rest],[.19,...rest],[.44,.008,-.021,6,0],[1,.002,-.006,2,0]],
    },
    thank:{
        body:[[0,...rest],[.40,0,.017,0,-.014],[1,...rest]],
        head:[[0,...rest],[.47,0,.020,1.5,-.025],[1,...rest]],
        eyeLeft:blink,eyeRight:blink,
    },
    wave:{
        body:[[0,...rest],[.26,0,-.010,-.7,0],[.72,0,-.004,.5,0],[1,...rest]],
        gesture:[[0,...rest],[.18,.002,-.012,5,0],[.34,.002,-.013,-7,0],[.52,.002,-.012,7,0],[.70,0,-.007,-4,0],[.86,0,-.003,2,0],[1,...rest]],
    },
};

function pose(preset,regions,time,strength) {
    return Object.keys(regions).flatMap(name=>{
        const keys=presets[preset][name];
        if (!keys || !regions[name]) return rest;
        const i=keys.findIndex(k=>time<=k[0]);
        if (i===0) return keys[0].slice(1);
        const a=keys[i-1], b=keys[i];
        const [x,y,angle,scale]=ease(a.slice(1),b.slice(1),(time-a[0])/(b[0]-a[0]));
        return [x*strength,y*strength,angle*strength*Math.PI/180,scale*strength];
    });
}

module.exports={presets,pose};
