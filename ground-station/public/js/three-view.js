// 3D attitude view using the real MADAR-01 CAD assembly (converted from the SolidWorks STEP export to GLB).
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const COLORS = { frame: 0xc9cdd8, sail: 0xe2aa3c, solar: 0x2a4fa8, tray: 0x7d8699, mech: 0x55555c };

const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.outputColorSpace = THREE.SRGBColorSpace;
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(35, 1, 1, 5000);
camera.position.set(270, 240, 300);
const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(0, 30, 0); controls.enableDamping = true; controls.enablePan = false; controls.minDistance = 150; controls.maxDistance = 1200;

scene.add(new THREE.HemisphereLight(0xd8d0ff, 0x1a1428, 1.2));
const sun = new THREE.DirectionalLight(0xffffff, 2.2); sun.position.set(300, 500, 200); scene.add(sun);
const rim = new THREE.DirectionalLight(0x8b7cff, 1.2); rim.position.set(-400, -100, -300); scene.add(rim);

// body-frame group: attitude is applied here
const body = new THREE.Group(); scene.add(body);
// body axes
const axes = new THREE.Group();
[[0xff5d6c, [1, 0, 0]], [0x3fd488, [0, 1, 0]], [0x4fd1e8, [0, 0, 1]]].forEach(([c, d]) => {
  axes.add(new THREE.ArrowHelper(new THREE.Vector3(...d), new THREE.Vector3(0, 0, 0), 150, c, 14, 8));
});
body.add(axes);
// reference ring (inertial)
const ring = new THREE.Mesh(new THREE.RingGeometry(210, 212, 96), new THREE.MeshBasicMaterial({ color: 0x3a3156, side: THREE.DoubleSide }));
ring.rotation.x = -Math.PI / 2; ring.position.y = -90; scene.add(ring);
const grid = new THREE.PolarGridHelper(210, 12, 4, 64, 0x2a2340, 0x2a2340); grid.position.y = -90; scene.add(grid);

// wheel indicator (spins with wheel rpm)
const wheel = new THREE.Mesh(new THREE.TorusGeometry(26, 3, 8, 32), new THREE.MeshStandardMaterial({ color: 0xffb547, emissive: 0x553300 }));
wheel.rotation.x = Math.PI / 2; body.add(wheel);
const spoke = new THREE.Mesh(new THREE.BoxGeometry(50, 2, 4), new THREE.MeshStandardMaterial({ color: 0xffb547 })); wheel.add(spoke);
spoke.rotation.x = Math.PI / 2;

let model = null; let hostEl = null;

// The CAD export has a solar panel on all four sides; MADAR-1 flies three. Drop one side's triangles.
const DROP_PANEL = 'x-';   // which side has no panel: 'x+', 'x-', 'z+' or 'z-'
function keepPanels(geo, drop) {
  const pos = geo.attributes.position, idx = geo.index; if (!idx) return;
  const axis = drop[0] === 'x' ? 0 : 2, sign = drop[1] === '+' ? 1 : -1, out = [];
  for (let i = 0; i < idx.count; i += 3) {
    let c = 0; for (let k = 0; k < 3; k++) c += pos.getComponent(idx.getX(i + k), axis);
    if (sign * c / 3 > 48) continue;           // triangle belongs to the dropped panel
    out.push(idx.getX(i), idx.getX(i + 1), idx.getX(i + 2));
  }
  geo.setIndex(out);
}
const loader = new GLTFLoader();
loader.load('/models/madar.glb', (gltf) => {
  model = gltf.scene;
  model.traverse((o) => {
    if (o.isMesh) {
      o.geometry.deleteAttribute('color');
      if (!o.geometry.attributes.normal) o.geometry.computeVertexNormals();
      const key = (o.name || o.parent?.name || '').toLowerCase();
      const k = Object.keys(COLORS).find((c) => key.includes(c)) || 'frame';
      if (k === 'solar') keepPanels(o.geometry, DROP_PANEL);
      o.material = new THREE.MeshStandardMaterial({ color: COLORS[k], metalness: k === 'solar' ? 0.5 : 0.15, roughness: k === 'solar' ? 0.3 : 0.65, side: THREE.DoubleSide, flatShading: true });
    }
  });
  // centre on the main frame so rotation happens about the cube centre
  const frame = model.getObjectByName('frame') || model;
  const box = new THREE.Box3().setFromObject(frame); const c = box.getCenter(new THREE.Vector3());
  model.position.sub(c);
  body.add(model);
  wheel.position.set(0, -10, 0);
  hostEl?.querySelector('.three-msg')?.remove();
}, undefined, () => { if (hostEl) { const m = hostEl.querySelector('.three-msg'); if (m) m.textContent = 'CAD model failed to load'; } });

// the MPU6500 is mounted on its side: these readings mean the satellite is sitting upright
// (after Zero attitude the readings are already near 0, so no offset is applied)
const MOUNT = { roll: -87.8, pitch: 11.2 };
const target = { roll: 0, pitch: 0, yaw: 0, rpm: 0, follow: true };
let cur = { roll: 0, pitch: 0, yaw: 0 };

function mount(id) {
  const el = document.getElementById(id); if (!el) return;
  hostEl = el;
  if (!model && !el.querySelector('.three-msg')) { const m = document.createElement('div'); m.className = 'three-msg'; m.textContent = 'Loading CAD model…'; el.appendChild(m); }
  el.appendChild(renderer.domElement);
  resize();
}
function resize() {
  if (!hostEl) return;
  const w = hostEl.clientWidth, h = hostEl.clientHeight; if (!w || !h) return;
  renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix();
}
new ResizeObserver(resize).observe(document.body);

function angLerp(a, b, t) { let d = ((b - a + 540) % 360) - 180; return a + d * t; }
let last = performance.now();
function tick(now) {
  const dt = Math.min(0.1, (now - last) / 1000); last = now;
  if (hostEl && hostEl.offsetParent !== null) {
    const k = 1 - Math.pow(0.002, dt);
    cur.roll = angLerp(cur.roll, target.follow ? target.roll : 0, k);
    cur.pitch = angLerp(cur.pitch, target.follow ? target.pitch : 0, k);
    cur.yaw = angLerp(cur.yaw, target.follow ? target.yaw : 0, k);
    const d = Math.PI / 180;
    body.rotation.set(cur.pitch * d, -cur.yaw * d, cur.roll * d, 'YXZ');
    wheel.rotation.z += (target.rpm / 60) * 2 * Math.PI * dt * 0.05; // visualised at 1/20 speed
    controls.update();
    renderer.render(scene, camera);
  }
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);

window.ThreeView = {
  mount,
  set(p) {
    if (!p) return;
    if (p.roll !== undefined) { const z = Math.abs(p.roll) < 45; target.roll = p.roll - (z ? 0 : MOUNT.roll); if (p.pitch !== undefined) target.pitch = p.pitch - (z ? 0 : MOUNT.pitch); }
    else if (p.pitch !== undefined) target.pitch = p.pitch;
    if (p.yaw !== undefined) target.yaw = p.yaw; if (p.wheelRpm !== undefined) target.rpm = p.wheelRpm; },
  follow(v) { target.follow = v; },
};
window.dispatchEvent(new Event('threeview-ready'));
