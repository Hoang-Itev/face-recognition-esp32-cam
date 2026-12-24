import { useEffect, useRef } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";

/* ---------- KPI card ---------- */
function Kpi({
  label, value, sub, color, barWidth,
}: {
  label: string; value: number; sub: string; color: string; barWidth: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current; if (!el) return;
    let v = 0;
    const step = Math.max(1, Math.round(value / 35));
    const t = setInterval(() => {
      v += step;
      if (v >= value) { v = value; clearInterval(t); }
      const valEl = el.querySelector<HTMLElement>(".kpi-val");
      if (valEl) valEl.textContent = String(v);
    }, 20);
    const bar = el.querySelector<HTMLElement>(".kpi-bar-i");
    if (bar) setTimeout(() => (bar.style.width = barWidth), 300);
    return () => clearInterval(t);
  }, [value, barWidth]);

  return (
    <div ref={ref} className="kpi tilt relative p-4 rounded-2xl bg-gradient-to-br from-smoke-750 to-smoke-800 border border-smoke-700 overflow-hidden transition" data-tilt="12">
      <div className="glare" />
      <div className="text-[9px] tracking-[.2em] text-ash-500 font-bold">{label}</div>
      <div className={`kpi-val text-[38px] font-bold leading-none my-2.5 bg-gradient-to-br ${color} bg-clip-text text-transparent font-mono`}>0</div>
      <div className="text-[10px] text-ash-500">{sub}</div>
      <div className="h-[3px] rounded bg-white/5 mt-3 overflow-hidden">
        <i className="kpi-bar-i block h-full w-0 rounded bg-gradient-to-r from-neon-pink to-[#FF8A5B] transition-[width] duration-[1.4s]" />
      </div>
    </div>
  );
}

/* ---------- Panel wrapper ---------- */
function Panel({
  title, hint, children, className = "",
}: { title: string; hint?: string; children: React.ReactNode; className?: string }) {
  return (
    <div className={`tilt relative p-5 rounded-2xl bg-gradient-to-br from-smoke-750 to-smoke-800 border border-smoke-700 overflow-hidden transition hover:border-neon-cyan/30 ${className}`} data-tilt="6">
      <div className="glare" />
      <h3 className="m-0 text-sm font-semibold">{title}</h3>
      {hint && <div className="text-[10px] text-ash-500 mb-3.5">{hint}</div>}
      {children}
    </div>
  );
}

/* ---------- Mini stat ---------- */
function Mini({ label, value, color }: { label: string; value: string; color?: string }) {
  return (
    <div className="bg-white/[.03] border border-smoke-700 rounded-lg px-3 py-2.5">
      <div className="text-[8px] tracking-[.18em] text-ash-500 font-bold">{label}</div>
      <div className="text-lg font-bold mt-1 font-mono" style={{ color }}>{value}</div>
    </div>
  );
}

/* ---------- Three.js scene helper ---------- */
function useThreeScene(
  setup: (scene: THREE.Scene, camera: THREE.PerspectiveCamera, renderer: THREE.WebGLRenderer, canvas: HTMLCanvasElement) => {
    update?: (t: number) => void;
    controls?: OrbitControls;
  },
) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current; const box = boxRef.current;
    if (!canvas || !box) return;
    const w = box.clientWidth, h = box.clientHeight;
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    renderer.setSize(w, h, false);

    const scene = new THREE.Scene();
    scene.fog = new THREE.FogExp2(0x08090C, 0.08);

    const camera = new THREE.PerspectiveCamera(45, w / h, 0.1, 100);
    camera.position.set(0, 0.2, 5.5);

    scene.add(new THREE.AmbientLight(0x404060, 1.5));
    const d1 = new THREE.DirectionalLight(0xFF2D95, 2.5); d1.position.set(5, 5, 5); scene.add(d1);
    const d2 = new THREE.DirectionalLight(0x00E5FF, 2.0); d2.position.set(-5, -3, 4); scene.add(d2);
    const d3 = new THREE.PointLight(0xFF6B35, 3, 20); d3.position.set(0, 0, 4); scene.add(d3);

    const { update, controls } = setup(scene, camera, renderer, canvas);

    let raf = 0;
    const loop = (t: number) => {
      if (controls) controls.update();
      if (update) update(t);
      renderer.render(scene, camera);
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);

    const onResize = () => {
      const nw = box.clientWidth, nh = box.clientHeight;
      renderer.setSize(nw, nh, false);
      camera.aspect = nw / nh; camera.updateProjectionMatrix();
    };
    addEventListener("resize", onResize);
    return () => { cancelAnimationFrame(raf); removeEventListener("resize", onResize); renderer.dispose(); };
  }, []);

  return { canvasRef, boxRef };
}

/* ---------- 1. Face Mesh ---------- */
function FaceMesh() {
  const { canvasRef, boxRef } = useThreeScene((scene, camera, _renderer, canvas) => {
    const N = 106;
    const positions: number[] = [], colors: number[] = [];
    for (let i = 0; i < N; i++) {
      const t = i / N;
      const phi = Math.acos(1 - 2 * t);
      const theta = Math.PI * (1 + Math.sqrt(5)) * i;
      const r = 1.15;
      let x = r * Math.sin(phi) * Math.cos(theta);
      let y = r * Math.cos(phi) * 0.85;
      let z = r * Math.sin(phi) * Math.sin(theta) * 0.75;
      x *= 0.85; y *= 1.05;
      positions.push(x, y, z);
      const c = new THREE.Color().setHSL(0.9 + y * 0.05, 0.9, 0.55 + z * 0.1);
      colors.push(c.r, c.g, c.b);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
    const points = new THREE.Points(geo, new THREE.PointsMaterial({
      size: 0.08, vertexColors: true, transparent: true, opacity: 0.95, blending: THREE.AdditiveBlending,
    }));
    scene.add(points);

    const linePos: number[] = [];
    const p = geo.attributes.position;
    for (let i = 0; i < N; i++) for (let j = i + 1; j < N; j++) {
      const dx = p.getX(i) - p.getX(j), dy = p.getY(i) - p.getY(j), dz = p.getZ(i) - p.getZ(j);
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (d < 0.42) linePos.push(p.getX(i), p.getY(i), p.getZ(i), p.getX(j), p.getY(j), p.getZ(j));
    }
    const lineGeo = new THREE.BufferGeometry();
    lineGeo.setAttribute("position", new THREE.Float32BufferAttribute(linePos, 3));
    const lines = new THREE.LineSegments(lineGeo, new THREE.LineBasicMaterial({
      color: 0xFF2D95, transparent: true, opacity: 0.25, blending: THREE.AdditiveBlending,
    }));
    scene.add(lines);

    const controls = new OrbitControls(camera, canvas);
    controls.enableDamping = true;
    controls.dampingFactor = 0.06;
    controls.autoRotate = true;
    controls.autoRotateSpeed = 1.2;

    return {
      update: () => { points.rotation.y += 0.002; lines.rotation.y += 0.002; },
      controls,
    };
  });

  return (
    <Panel title="3D FACE MESH · LANDMARK 106" hint="Kéo chuột để xoay 360° · Lăn chuột để zoom">
      <div ref={boxRef} className="canvas-box h-[320px]">
        <canvas ref={canvasRef} />
        <div className="absolute bottom-2.5 left-3 text-[9px] text-ash-500 tracking-[.1em] pointer-events-none">
          DRAG TO ORBIT · SCROLL TO ZOOM
        </div>
      </div>
      <div className="grid grid-cols-3 gap-2.5 mt-3.5">
        <Mini label="YAW" value="-12.4°" color="#00E5FF" />
        <Mini label="PITCH" value="+6.8°" color="#FF2D95" />
        <Mini label="ROLL" value="-2.1°" color="#FF6B35" />
      </div>
    </Panel>
  );
}

/* ---------- 2. Shield ---------- */
function Shield() {
  const { canvasRef, boxRef } = useThreeScene((scene, camera, _renderer, canvas) => {
    const shield = new THREE.Mesh(
      new THREE.IcosahedronGeometry(1.4, 1),
      new THREE.MeshStandardMaterial({
        color: 0x00E5FF, emissive: 0x00E5FF, emissiveIntensity: 0.35,
        wireframe: true, transparent: true, opacity: 0.55, roughness: 0.2, metalness: 0.8,
      }),
    );
    scene.add(shield);
    const inner = new THREE.Mesh(
      new THREE.SphereGeometry(0.95, 32, 32),
      new THREE.MeshBasicMaterial({ color: 0xFF2D95, transparent: true, opacity: 0.12, blending: THREE.AdditiveBlending }),
    );
    scene.add(inner);
    const pPos: number[] = [];
    for (let i = 0; i < 200; i++) {
      const r = 1.8 + Math.random() * 0.8;
      const th = Math.random() * Math.PI * 2;
      const ph = Math.acos(2 * Math.random() - 1);
      pPos.push(r * Math.sin(ph) * Math.cos(th), r * Math.cos(ph), r * Math.sin(ph) * Math.sin(th));
    }
    const pGeo = new THREE.BufferGeometry();
    pGeo.setAttribute("position", new THREE.Float32BufferAttribute(pPos, 3));
    const particles = new THREE.Points(pGeo, new THREE.PointsMaterial({
      size: 0.035, color: 0xFF6B35, transparent: true, opacity: 0.8, blending: THREE.AdditiveBlending,
    }));
    scene.add(particles);

    const controls = new OrbitControls(camera, canvas);
    controls.enableDamping = true;
    controls.dampingFactor = 0.06;
    controls.autoRotate = true;
    controls.autoRotateSpeed = 1.5;

    return {
      update: () => {
        shield.rotation.y += 0.004; shield.rotation.x += 0.002;
        particles.rotation.y -= 0.003; particles.rotation.x += 0.001;
        inner.scale.setScalar(1 + Math.sin(Date.now() * 0.002) * 0.05);
      },
      controls,
    };
  });

  return (
    <Panel title="ANTI-SPOOF SHIELD" hint="Lá chắn 3D · Particle quỹ đạo">
      <div ref={boxRef} className="canvas-box h-[320px]">
        <canvas ref={canvasRef} />
        <div className="absolute bottom-2.5 left-3 text-[9px] text-ash-500 tracking-[.1em] pointer-events-none">
          3D SHIELD · ORBIT
        </div>
      </div>
      <div className="grid grid-cols-3 gap-2.5 mt-3.5">
        <Mini label="REAL SCORE" value="0.87" color="#3DD68C" />
        <Mini label="STATUS" value="REAL" color="#3DD68C" />
        <Mini label="FPS" value="60" />
      </div>
    </Panel>
  );
}

/* ---------- 3. Line chart (Canvas 2D) ---------- */
function LineChart() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const canvas = canvasRef.current, box = boxRef.current;
    if (!canvas || !box) return;
    const w = box.clientWidth, h = box.clientHeight;
    const dpr = Math.min(devicePixelRatio, 2);
    canvas.width = w * dpr; canvas.height = h * dpr;
    canvas.style.width = w + "px"; canvas.style.height = h + "px";
    const ctx = canvas.getContext("2d")!;
    ctx.scale(dpr, dpr);

    const data = [82, 88, 91, 85, 94, 96, 95];
    const labels = ["18/12", "19/12", "20/12", "21/12", "22/12", "23/12", "24/12"];
    const pad = { l: 36, r: 12, t: 16, b: 24 };
    const cw = w - pad.l - pad.r, ch = h - pad.t - pad.b;
    const minV = 70, maxV = 100;
    const x = (i: number) => pad.l + (i / (data.length - 1)) * cw;
    const y = (v: number) => pad.t + ch - ((v - minV) / (maxV - minV)) * ch;

    ctx.strokeStyle = "rgba(255,255,255,.06)"; ctx.lineWidth = 1;
    for (let i = 0; i <= 4; i++) {
      const yy = pad.t + (i / 4) * ch;
      ctx.beginPath(); ctx.moveTo(pad.l, yy); ctx.lineTo(w - pad.r, yy); ctx.stroke();
      ctx.fillStyle = "rgba(138,143,158,.7)";
      ctx.font = "9px 'JetBrains Mono'";
      ctx.textAlign = "right";
      ctx.fillText((maxV - (i / 4) * (maxV - minV)).toFixed(0), pad.l - 6, yy + 3);
    }
    const grad = ctx.createLinearGradient(0, pad.t, 0, pad.t + ch);
    grad.addColorStop(0, "rgba(255,45,149,.35)"); grad.addColorStop(1, "rgba(255,45,149,0)");
    ctx.beginPath(); ctx.moveTo(x(0), y(data[0]));
    data.forEach((v, i) => { if (i > 0) ctx.lineTo(x(i), y(v)); });
    ctx.lineTo(x(data.length - 1), pad.t + ch); ctx.lineTo(x(0), pad.t + ch); ctx.closePath();
    ctx.fillStyle = grad; ctx.fill();

    ctx.beginPath();
    data.forEach((v, i) => { i === 0 ? ctx.moveTo(x(i), y(v)) : ctx.lineTo(x(i), y(v)); });
    ctx.strokeStyle = "#FF2D95"; ctx.lineWidth = 2.5;
    ctx.shadowColor = "#FF2D95"; ctx.shadowBlur = 12; ctx.stroke(); ctx.shadowBlur = 0;

    data.forEach((v, i) => {
      ctx.beginPath(); ctx.arc(x(i), y(v), 3.5, 0, Math.PI * 2);
      ctx.fillStyle = "#08090C"; ctx.fill();
      ctx.strokeStyle = "#FF2D95"; ctx.lineWidth = 2; ctx.stroke();
    });
    ctx.fillStyle = "rgba(138,143,158,.7)"; ctx.font = "8px 'JetBrains Mono'"; ctx.textAlign = "center";
    labels.forEach((l, i) => ctx.fillText(l, x(i), h - 6));
  }, []);
  return (
    <Panel title="TỶ LỆ ĐÚNG GIỜ · 7 NGÀY" hint="Biểu đồ chi tiết · Grid · Tooltip">
      <div ref={boxRef} className="h-[220px] relative">
        <canvas ref={canvasRef} className="w-full h-full" />
      </div>
      <div className="grid grid-cols-3 gap-2.5 mt-3.5">
        <Mini label="TỔNG 7 NGÀY" value="892" />
        <Mini label="ĐI TRỄ" value="43" color="#FFB703" />
        <Mini label="TỶ LỆ" value="95.2%" color="#3DD68C" />
      </div>
    </Panel>
  );
}

/* ---------- 4. 3D Bars ---------- */
function Bars3D() {
  const { canvasRef, boxRef } = useThreeScene((scene, camera, _renderer, canvas) => {
    camera.position.set(4, 3.5, 5.5); camera.lookAt(0, 0.5, 0);
    const data = [0.4, 0.75, 0.55, 0.3, 0.65, 0.2];
    const colors = [0xFF2D95, 0x3DD68C, 0x00E5FF, 0xFF6B35, 0x3DD68C, 0xFFB703];
    const group = new THREE.Group();
    data.forEach((v, i) => {
      const hh = v * 2.2;
      const bar = new THREE.Mesh(
        new THREE.BoxGeometry(0.55, hh, 0.55),
        new THREE.MeshStandardMaterial({
          color: colors[i], emissive: colors[i], emissiveIntensity: 0.25, roughness: 0.3, metalness: 0.6,
        }),
      );
      bar.position.set((i - 2.5) * 0.85, hh / 2, 0);
      group.add(bar);
    });
    scene.add(group);
    const grid = new THREE.GridHelper(8, 12, 0x1E2230, 0x1E2230);
    grid.position.y = -0.02; scene.add(grid);

    const controls = new OrbitControls(camera, canvas);
    controls.enableDamping = true;
    controls.dampingFactor = 0.06;
    controls.autoRotate = true;
    controls.autoRotateSpeed = 0.8;

    return { controls };
  });
  return (
    <Panel title="3D ATTENDANCE BARS" hint="Cột 3D xoay được · Hover đổi màu">
      <div ref={boxRef} className="canvas-box h-[260px]">
        <canvas ref={canvasRef} />
        <div className="absolute bottom-2.5 left-3 text-[9px] text-ash-500 tracking-[.1em] pointer-events-none">
          3D BARS · ORBIT
        </div>
      </div>
    </Panel>
  );
}

/* ---------- 5. Floor map ---------- */
function FloorMap() {
  const { canvasRef, boxRef } = useThreeScene((scene, camera, _renderer, canvas) => {
    camera.position.set(4, 4.5, 5); camera.lookAt(0, 0, 0);
    const floor = new THREE.Mesh(
      new THREE.BoxGeometry(4, 0.1, 3),
      new THREE.MeshStandardMaterial({ color: 0x161A22, roughness: 0.8, metalness: 0.2 }),
    );
    floor.position.y = -0.05; scene.add(floor);
    const grid = new THREE.GridHelper(4, 8, 0x2A2F3E, 0x1E2230);
    grid.position.y = 0.01; scene.add(grid);
    const beacons = [
      { x: -1.2, z: -0.6, c: 0x3DD68C }, { x: 0.2, z: 0.4, c: 0xFFB703 },
      { x: 1.3, z: -0.3, c: 0xFF433D }, { x: -0.5, z: 0.8, c: 0x3DD68C },
      { x: 0.9, z: -0.9, c: 0x00E5FF },
    ];
    beacons.forEach((b) => {
      const cone = new THREE.Mesh(
        new THREE.ConeGeometry(0.12, 0.5, 16),
        new THREE.MeshStandardMaterial({ color: b.c, emissive: b.c, emissiveIntensity: 0.8 }),
      );
      cone.position.set(b.x, 0.3, b.z); scene.add(cone);
      const ring = new THREE.Mesh(
        new THREE.RingGeometry(0.16, 0.2, 24),
        new THREE.MeshBasicMaterial({ color: b.c, transparent: true, opacity: 0.6, side: THREE.DoubleSide }),
      );
      ring.rotation.x = -Math.PI / 2; ring.position.set(b.x, 0.02, b.z); scene.add(ring);
    });

    const controls = new OrbitControls(camera, canvas);
    controls.enableDamping = true;
    controls.dampingFactor = 0.06;
    controls.autoRotate = true;
    controls.autoRotateSpeed = 0.6;

    return { controls };
  });
  return (
    <Panel title="3D FLOOR MAP" hint="Sơ đồ tầng · Beacon nhân viên">
      <div ref={boxRef} className="canvas-box h-[260px]">
        <canvas ref={canvasRef} />
        <div className="absolute bottom-2.5 left-3 text-[9px] text-ash-500 tracking-[.1em] pointer-events-none">
          ISOMETRIC FLOOR · ORBIT
        </div>
      </div>
    </Panel>
  );
}

/* ---------- Page ---------- */
export default function DashboardPage() {
  return (
    <>
      <p className="text-[10px] tracking-[.24em] text-ash-500 font-bold mb-3.5">
        TỔNG QUAN VẬN HÀNH · 3D INTERACTIVE · MONOCHROME NEON
      </p>

      <div className="grid grid-cols-4 gap-4 mb-5" style={{ perspective: "1600px" }}>
        <Kpi label="CÓ MẶT HÔM NAY" value={128} sub="↑ +12 so với hôm qua" color="from-white to-neon-pink" barWidth="82%" />
        <Kpi label="ĐI TRỄ HÔM NAY" value={7} sub="0 lượt so với hôm qua" color="from-white to-neon-orange" barWidth="22%" />
        <Kpi label="VẮNG MẶT (ĐỘNG)" value={3} sub="Chưa enroll: 0" color="from-white to-neon-cyan" barWidth="12%" />
        <Kpi label="VI PHẠM CHỜ DUYỆT" value={5} sub="2 HIGH · 3 MED" color="from-white to-neon-green" barWidth="35%" />
      </div>

      <div className="grid grid-cols-[1.2fr_.8fr_.9fr] gap-4" style={{ perspective: "1600px" }}>
        <FaceMesh />
        <Shield />
        <LineChart />
      </div>

      <div className="grid grid-cols-[1.2fr_.8fr_.9fr] gap-4 mt-4" style={{ perspective: "1600px" }}>
        <Bars3D />
        <FloorMap />
        <Panel title="CAMERA STATUS" hint="Trạng thái thiết bị realtime">
          <div className="flex flex-col gap-2.5 mt-2">
            {[
              { name: "Cổng Chính", color: "#3DD68C", meta: "ONLINE · 60fps" },
              { name: "Tầng 2", color: "#FFB703", meta: "LATENCY 42ms" },
              { name: "Kho Bãi", color: "#FF433D", meta: "OFFLINE · 2h" },
            ].map((c) => (
              <div key={c.name} className="flex items-center gap-2.5 px-3 py-2.5 rounded-lg bg-white/[.03] border border-smoke-700">
                <span className="w-2 h-2 rounded-full" style={{ background: c.color, boxShadow: `0 0 8px ${c.color}` }} />
                <span className="text-xs font-semibold">{c.name}</span>
                <span className="ml-auto text-[10px] text-ash-500 font-mono">{c.meta}</span>
              </div>
            ))}
          </div>
          <div className="grid grid-cols-3 gap-2.5 mt-3.5">
            <Mini label="TỔNG CAM" value="3" />
            <Mini label="ONLINE" value="2" color="#3DD68C" />
            <Mini label="OFFLINE" value="1" color="#FF433D" />
          </div>
        </Panel>
      </div>
    </>
  );
}