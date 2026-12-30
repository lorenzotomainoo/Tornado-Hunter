import * as THREE from 'three';
import type { QualityProfile } from './GraphicsQualityManager';
import type { Weather } from './WeatherSystem';

export class LightingSystem {
  public readonly sun: THREE.DirectionalLight;
  public readonly hemi: THREE.HemisphereLight;
  public readonly flashLight: THREE.DirectionalLight;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly pmrem: THREE.PMREMGenerator;
  private readonly envScene: THREE.Scene;
  private readonly envCamera: THREE.OrthographicCamera;
  private readonly envQuadGeo: THREE.PlaneGeometry;
  private readonly envQuadMat: THREE.ShaderMaterial;
  private readonly equirectRT: THREE.WebGLRenderTarget;
  private readonly envUniforms: {
    zenith: THREE.IUniform<THREE.Color>;
    horizon: THREE.IUniform<THREE.Color>;
    ground: THREE.IUniform<THREE.Color>;
    sunDir: THREE.IUniform<THREE.Vector3>;
    sunColor: THREE.IUniform<THREE.Color>;
    cover: THREE.IUniform<number>;
  };

  private envRT: THREE.WebGLRenderTarget | null = null;
  private iblTimer = 99;
  private iblInterval = 5.0;
  private lastIblCover = -1;
  private lastIblDark = -1;
  private lastIblNight = -1;
  private lastIblSunX = -2;
  private lastIblSunY = -2;
  private lastIblSunZ = -2;
  private shadowDistance = 68;
  private shadowFrame = 0;
  private shadowDirty = true;
  private lastFocusX = Number.NaN;
  private lastFocusY = Number.NaN;
  private lastFocusZ = Number.NaN;
  private lastSunX = Number.NaN;
  private lastSunY = Number.NaN;
  private lastSunZ = Number.NaN;
  private readonly tmpTarget = new THREE.Vector3();
  private readonly tmpDir = new THREE.Vector3();
  private readonly tmpRight = new THREE.Vector3();
  private readonly tmpUp = new THREE.Vector3();
  private readonly worldUp = new THREE.Vector3(0, 1, 0);
  private readonly groundCol = new THREE.Color();
  private readonly skyCol = new THREE.Color();

  constructor(renderer: THREE.WebGLRenderer, scene: THREE.Scene) {
    this.renderer = renderer;
    this.scene = scene;

    // Directional Sun / Moon Light with crisp bilinear PCFSoftShadowMap (zero stochastic dot noise!)
    this.sun = new THREE.DirectionalLight(0xfff0d8, 2.6);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    this.sun.shadow.camera.near = 1;
    this.sun.shadow.camera.far = 360;
    this.sun.shadow.bias = -0.00024;
    this.sun.shadow.normalBias = 0.024;
    this.sun.shadow.radius = 2.4;
    scene.add(this.sun);
    scene.add(this.sun.target);

    // Per-light manual shadow cadence: full rate when driving in daylight,
    // half-rate during dense overcast storms/night, quarter-rate parked, zero updates when paused.
    this.sun.shadow.autoUpdate = false;
    this.sun.shadow.needsUpdate = true;

    // Sky-to-ground Hemisphere Light
    this.hemi = new THREE.HemisphereLight(0xaab8c2, 0x3f3220, 1.25);
    scene.add(this.hemi);

    // Dedicated Lightning Flash Light (activates transiently on strikes)
    this.flashLight = new THREE.DirectionalLight(0xcce0ff, 0);
    this.flashLight.castShadow = false;
    scene.add(this.flashLight);
    scene.add(this.flashLight.target);

    // Fast zero-allocation Equirectangular PMREM IBL (512x256 -> 128^2 CubeUV, 4x faster & 75% less VRAM than 1024x512!)
    this.pmrem = new THREE.PMREMGenerator(renderer);
    this.pmrem.compileEquirectangularShader();

    this.equirectRT = new THREE.WebGLRenderTarget(512, 256, {
      type: THREE.HalfFloatType,
      depthBuffer: false,
      stencilBuffer: false,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      generateMipmaps: false,
    });
    this.equirectRT.texture.mapping = THREE.EquirectangularReflectionMapping;

    this.envUniforms = {
      zenith: { value: new THREE.Color(0x3b6594) },
      horizon: { value: new THREE.Color(0xaab8c2) },
      ground: { value: new THREE.Color(0x282115) },
      sunDir: { value: new THREE.Vector3(-0.6, 0.45, 0.65).normalize() },
      sunColor: { value: new THREE.Color(0xfff0d4) },
      cover: { value: 0.35 },
    };

    this.envCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.envScene = new THREE.Scene();
    this.envQuadGeo = new THREE.PlaneGeometry(2, 2);
    this.envQuadMat = new THREE.ShaderMaterial({
      depthTest: false,
      depthWrite: false,
      uniforms: this.envUniforms,
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = vec4(position.xy, 0.0, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 zenith, horizon, ground, sunDir, sunColor;
        uniform float cover;
        varying vec2 vUv;
        void main() {
          // Exact inverse of Three.js equirectUv(dir)
          float phi = (vUv.x - 0.5) * 6.2831853;
          float elev = (vUv.y - 0.5) * 3.14159265;
          float cosE = cos(elev);
          vec3 d = vec3(cos(phi) * cosE, sin(elev), sin(phi) * cosE);

          vec3 sky = mix(horizon, zenith, pow(max(d.y, 0.0), 0.55));
          float cloudBand = sin(d.x * 5.0 + d.z * 3.0) * sin(d.z * 6.0 - d.x * 4.0) * 0.5 + 0.5;
          sky = mix(sky, mix(horizon * 0.72, zenith * 0.85, cloudBand), cover * smoothstep(0.02, 0.45, d.y) * 0.65);
          float s = max(dot(d, normalize(sunDir)), 0.0);
          sky += sunColor * (pow(s, 180.0) * 4.0 + pow(s, 10.0) * 0.35) * (1.0 - cover * 0.75);
          // Bright horizon strip and distant tree line: gives the paint crisp reflection lines
          sky += horizon * 0.45 * exp(-abs(d.y - 0.05) * 28.0);
          vec3 col = d.y >= 0.0 ? sky : mix(horizon * 0.65, ground, pow(clamp(-d.y, 0.0, 1.0), 0.45));
          float az = (d.x * d.x + d.z * d.z) > 1e-6 ? atan(d.z, d.x) : 0.0;
          float trees = 0.012 + 0.022 * max(0.0, sin(az * 17.0) * sin(az * 41.0 + 1.3));
          col = mix(col, ground * 0.6, (1.0 - smoothstep(trees, trees + 0.006, d.y)) * smoothstep(-0.04, 0.0, d.y));
          gl_FragColor = vec4(col, 1.0);
        }
      `,
    });
    this.envScene.add(new THREE.Mesh(this.envQuadGeo, this.envQuadMat));
  }

  applyQuality(profile: QualityProfile): void {
    // Tight shadow frustum around the pickup keeps ~5.5cm/texel sharpness with 2048-2560 maps (zero 4096 fillrate waste!)
    this.shadowDistance = Math.min(profile.shadowDistance, 76);
    this.iblInterval = Math.max(4.0, profile.iblUpdateInterval * 2.5);
    this.sun.castShadow = profile.shadowsEnabled;
    this.sun.shadow.radius = profile.shadowRadius;

    const sz = profile.shadowMapSize;
    if (this.sun.shadow.mapSize.x !== sz) {
      this.sun.shadow.mapSize.set(sz, sz);
      if (this.sun.shadow.map) {
        this.sun.shadow.map.dispose();
        this.sun.shadow.map = null;
      }
    }
    const d = this.shadowDistance;
    const sunDist = Math.max(92, d * 1.45);
    const cam = this.sun.shadow.camera;
    cam.left = -d;
    cam.right = d;
    cam.top = d;
    cam.bottom = -d;
    cam.near = Math.max(8, sunDist - d * 1.15);
    cam.far = sunDist + d * 1.35;
    cam.updateProjectionMatrix();
    this.shadowDirty = true;
  }

  private refreshIBL(weather: Weather): void {
    this.envUniforms.zenith.value.copy(weather.env.zenith.value);
    this.envUniforms.horizon.value.copy(weather.env.sky.value);
    this.envUniforms.ground.value
      .setRGB(0.24, 0.19, 0.12)
      .multiplyScalar((1 - weather.env.dark.value * 0.5) * (1 - weather.night * 0.78));
    this.envUniforms.sunDir.value.copy(weather.env.sunDir.value);
    this.envUniforms.sunColor.value.copy(weather.env.sunColor.value);
    this.envUniforms.cover.value = weather.env.cover.value;

    const prevRT = this.renderer.getRenderTarget();
    const prevToneMapping = this.renderer.toneMapping;
    const prevAutoClear = this.renderer.autoClear;
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.renderer.autoClear = false;
    this.renderer.setRenderTarget(this.equirectRT);
    this.renderer.render(this.envScene, this.envCamera);
    this.renderer.autoClear = prevAutoClear;
    this.renderer.toneMapping = prevToneMapping;
    this.renderer.setRenderTarget(prevRT);

    // Reuse existing envRT after first frame (zero GPU texture allocation/disposal stalls!)
    const nextRT = this.pmrem.fromEquirectangular(this.equirectRT.texture, this.envRT);
    if (!this.envRT) {
      this.envRT = nextRT;
      this.scene.environment = nextRT.texture;
    }
  }

  update(dt: number, weather: Weather, focusPos: THREE.Vector3): void {
    const dark = weather.env.dark.value;
    const night = weather.night;
    const flash = weather.env.flash.value;
    const cover = weather.env.cover.value;

    this.tmpDir.copy(weather.env.sunDir.value).normalize();
    // Keep sun shadow elevation above grazing angle so shadows don't stretch to infinity
    if (this.tmpDir.y < 0.16) {
      this.tmpDir.y = 0.16;
      this.tmpDir.normalize();
    }

    // True light-space orthonormal texel-grid snapping eliminates shadow swimming on all slopes & headings!
    const shadowSpan = this.shadowDistance * 2;
    const texelSize = shadowSpan / Math.max(256, this.sun.shadow.mapSize.x);
    this.tmpRight.crossVectors(this.worldUp, this.tmpDir);
    if (this.tmpRight.lengthSq() < 1e-5) {
      this.tmpRight.set(1, 0, 0);
    } else {
      this.tmpRight.normalize();
    }
    this.tmpUp.crossVectors(this.tmpDir, this.tmpRight).normalize();

    const projR = Math.round(focusPos.dot(this.tmpRight) / texelSize) * texelSize;
    const projU = Math.round(focusPos.dot(this.tmpUp) / texelSize) * texelSize;
    const projD = Math.round(focusPos.dot(this.tmpDir) / texelSize) * texelSize;
    this.tmpTarget
      .copy(this.tmpRight)
      .multiplyScalar(projR)
      .addScaledVector(this.tmpUp, projU)
      .addScaledVector(this.tmpDir, projD);

    const sunDist = Math.max(92, this.shadowDistance * 1.45);
    this.sun.target.position.copy(this.tmpTarget);
    this.sun.position.copy(this.tmpTarget).addScaledVector(this.tmpDir, sunDist);
    this.sun.target.updateMatrixWorld();

    // Smart zero-lag shadow map update cadence
    if (this.sun.castShadow) {
      this.shadowFrame++;
      if (dt === 0 && !this.shadowDirty && !Number.isNaN(this.lastFocusX)) {
        // Paused: scene is frozen -> zero shadow map rebuilds!
      } else {
        const moveSq =
          (focusPos.x - this.lastFocusX) ** 2 +
          (focusPos.y - this.lastFocusY) ** 2 +
          (focusPos.z - this.lastFocusZ) ** 2;
        const sunMove =
          Math.abs(this.tmpDir.x - this.lastSunX) +
          Math.abs(this.tmpDir.y - this.lastSunY) +
          Math.abs(this.tmpDir.z - this.lastSunZ);
        const stationary = moveSq < 0.0004 && sunMove < 0.0005;
        // Force immediate rebuild on large jumps (e.g. 512m floating-origin rebase or truck reset!) so storm/night shadows never pop!
        const jumped = moveSq > 16;
        // During overcast storm gloom or dark night, sun shadows are softly diffused -> 37.5Hz half-rate saves 50% shadow GPU!
        const diffusedStorm = (cover > 0.68 && dark > 0.55) || night > 0.80;
        const shouldUpdate =
          this.shadowDirty ||
          jumped ||
          Number.isNaN(moveSq) ||
          (stationary ? (this.shadowFrame & 3) === 0 : diffusedStorm ? (this.shadowFrame & 1) === 0 : true);

        if (shouldUpdate) {
          this.sun.shadow.needsUpdate = true;
          this.shadowDirty = false;
          this.lastFocusX = focusPos.x;
          this.lastFocusY = focusPos.y;
          this.lastFocusZ = focusPos.z;
          this.lastSunX = this.tmpDir.x;
          this.lastSunY = this.tmpDir.y;
          this.lastSunZ = this.tmpDir.z;
        }
      }
    }

    this.sun.color.copy(weather.env.sunColor.value);
    const sunClear = (1 - cover * 0.62) * (1 - dark * 0.55);
    // At night, moon provides subtle cool silver directional light
    const baseSun = night > 0.5 ? 0.8 * (1 - dark * 0.55) : 3.6 * Math.max(0.14, sunClear);
    this.sun.intensity = baseSun;

    // Sky/ground hemisphere ambient light
    this.skyCol.copy(weather.env.zenith.value).lerp(weather.env.sky.value, 0.5);
    this.groundCol
      .setRGB(0.28, 0.23, 0.15)
      .multiplyScalar((1 - weather.env.wet.value * 0.35) * (1 - night * 0.72));
    this.hemi.color.copy(this.skyCol);
    this.hemi.groundColor.copy(this.groundCol);
    this.hemi.intensity = (1.1 * (1 - dark * 0.42) * (1 - night * 0.68) + 0.12) + flash * 1.65;

    // Dynamic Lightning Directional Flash aligned to strike direction
    if (flash > 0.01) {
      this.flashLight.intensity = flash * 6.5;
      this.flashLight.target.position.copy(focusPos);
      this.flashLight.position.copy(weather.env.flashPos.value);
      this.flashLight.target.updateMatrixWorld();
    } else {
      this.flashLight.intensity = 0;
    }

    // Strict delta-gated IBL sky refresh:
    // - Steady weather triggers ZERO PMREM rebuilds!
    // - Instant jump (manual weather/hour switch, skyDelta > 0.35) refreshes immediately.
    // - Gradual storm approach refreshes at most once every iblInterval when skyDelta > 0.075 (never during lightning flashes!).
    this.iblTimer += dt;
    const sd = weather.env.sunDir.value;
    const skyDelta =
      Math.abs(cover - this.lastIblCover) +
      Math.abs(dark - this.lastIblDark) +
      Math.abs(night - this.lastIblNight) +
      Math.abs(sd.y - this.lastIblSunY) +
      (Math.abs(sd.x - this.lastIblSunX) + Math.abs(sd.z - this.lastIblSunZ)) * 0.45;
    if (
      !this.envRT ||
      (flash < 0.05 && (skyDelta > 0.35 || (this.iblTimer >= this.iblInterval && skyDelta > 0.075)))
    ) {
      this.iblTimer = 0;
      this.lastIblCover = cover;
      this.lastIblDark = dark;
      this.lastIblNight = night;
      this.lastIblSunX = sd.x;
      this.lastIblSunY = sd.y;
      this.lastIblSunZ = sd.z;
      this.refreshIBL(weather);
    }

    // Dynamic exposure reacts subtly to lightning flashes & storm gloom
    this.renderer.toneMappingExposure = weather.exposure + flash * 0.18;
  }

  dispose(): void {
    this.equirectRT.dispose();
    if (this.envRT) this.envRT.dispose();
    this.pmrem.dispose();
    this.envQuadGeo.dispose();
    this.envQuadMat.dispose();
  }
}
