import * as THREE from 'three';

/** Small signs of life: a flock of birds by day, fireflies on dry nights. */
export function createWorldLife(scene: THREE.Scene) {
  // Birds: two flapping triangles each
  const wing = new THREE.BufferGeometry();
  wing.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0.18, 0.75, 0, -0.12, 0, 0, -0.14], 3));
  const birdMat = new THREE.MeshBasicMaterial({ color: 0x14161a, side: THREE.DoubleSide });
  const birds = Array.from({ length: 14 }, (_, i) => {
    const bird = new THREE.Group();
    const left = new THREE.Mesh(wing, birdMat);
    const right = new THREE.Mesh(wing, birdMat);
    right.scale.x = -1;
    bird.add(left, right);
    scene.add(bird);
    return { bird, left, right, phase: i * 2.4 };
  });

  // Fireflies: fixed in the world, wrapped in a box around the camera
  const COUNT = 260;
  const seeds = new Float32Array(COUNT * 3);
  for (let i = 0; i < seeds.length; i++) seeds[i] = Math.random();
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(seeds, 3));
  const uniforms = {
    time: { value: 0 },
    amount: { value: 0 },
    anchor: { value: new THREE.Vector2() },
    center: { value: new THREE.Vector3() },
  };
  const flies = new THREE.Points(
    geo,
    new THREE.ShaderMaterial({
      uniforms,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      vertexShader: /* glsl */ `
        uniform float time;
        uniform vec2 anchor;
        uniform vec3 center;
        varying float vGlow;
        void main() {
          vec2 drift = vec2(sin(time * 0.6 + position.y * 40.0), cos(time * 0.5 + position.x * 40.0)) * 0.8;
          vec2 xz = mod(position.xz * 60.0 + drift - anchor, 60.0) - 30.0;
          vec3 p = vec3(center.x + xz.x, center.y + position.y * 1.8 + sin(time + position.z * 50.0) * 0.2, center.z + xz.y);
          vGlow = pow(max(0.0, sin(time * (1.0 + position.x) + position.z * 90.0)), 3.0);
          vec4 mv = viewMatrix * vec4(p, 1.0);
          gl_PointSize = clamp(60.0 / -mv.z, 1.5, 9.0);
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float amount;
        varying float vGlow;
        void main() {
          float a = smoothstep(0.5, 0.0, length(gl_PointCoord - 0.5)) * vGlow * amount;
          gl_FragColor = vec4(vec3(2.4, 2.6, 0.7) * a, a);
        }
      `,
    }),
  );
  flies.frustumCulled = false;
  scene.add(flies);

  let time = 0;
  return {
    update(
      dt: number,
      camera: THREE.Camera,
      origin: { x: number; z: number },
      ground: number,
      night: number,
      rain: number,
    ): void {
      time += dt;
      const day = night < 0.4 && rain < 0.1;
      const cx = camera.position.x;
      const cz = camera.position.z;
      for (const b of birds) {
        b.bird.visible = day;
        if (!day) continue;
        const a = time * 0.09 + b.phase * 0.13;
        const r = 90 + (b.phase % 7) * 6;
        b.bird.position.set(cx + Math.cos(a) * r, ground + 34 + Math.sin(b.phase) * 7 + Math.sin(time + b.phase), cz + Math.sin(a) * r);
        b.bird.rotation.y = -a;
        const flap = Math.sin(time * 7 + b.phase) * 0.55;
        b.left.rotation.z = flap;
        b.right.rotation.z = -flap;
      }
      uniforms.time.value = time;
      uniforms.amount.value = night > 0.5 && rain < 0.1 ? 1 : 0;
      uniforms.anchor.value.set((origin.x + cx) % 60, (origin.z + cz) % 60);
      uniforms.center.value.set(cx, ground - 0.5, cz);
      flies.visible = uniforms.amount.value > 0;
    },
  };
}
