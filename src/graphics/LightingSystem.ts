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
  private iblInterval = 3.5;
  private lastIblCover = -1;
  private lastIblDark = -1;
  private lastIblNight = -1;
  private lastIblSunY = -2;
  private shadowDistance = 88;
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
    this.sun.shadow.radius = 2.5;
    scene.add(this.sun);
    scene.add(this.sun.target);

    // Per-light manual shadow cadence: updates every frame when moving in daylight,
    // half-rate during deep overcast storm gloom/night, and quarter-rate when stationary/paused.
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

    // Fast zero-allocation Equirectangular PMREM IBL (1 quad draw @ 256x128 -> 64^2 CubeUV, reusing envRT!)
    this.pmrem = new THREE.PMREMGenerator(renderer);
    this.pmrem.compileEquirectangularShader();

    this.equirectRT = new THREE.WebGLRenderTarget(256, 128, {
      type: THREE.HalfFloatType,
      depthBuffer: false,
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
    const envQuad = new THREE.Mesh(
      new THREE.PlaneGeometry(2, 2),
      new THREE.ShaderMaterial({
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
            vec3 col = d.y >= 0.0 ? sky : mix(horizon * 0.65, ground, pow(clamp(-d.y, 0.0, 1.0), 0.45));
            gl_FragColor = vec4(col, 1.0);
          }
        `,
      }),
    );
    this.envScene.add(envQuad);
  }

  applyQuality(profile: QualityProfile): void {
    // Tighter shadow frustum keeps high texel density around the pickup & road (3.5cm/texel on Ultra/Cinematic -> clean smooth shadows!)
    this.shadowDistance = Math.min(profile.shadowDistance, 84);
    this.iblInterval = Math.max(3.0, profile.iblUpdateInterval * 2.4);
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
    const sunDist = Math.max(95, d * 1.45);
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
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.renderer.setRenderTarget(this.equirectRT);
    this.renderer.render(this.envScene, this.envCamera);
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

    // Position directional shadow camera tightly around focusPos with texel-grid snapping to prevent shadow shimmer
    const shadowSpan = this.shadowDistance * 2;
    const texelSize = shadowSpan / Math.max(256, this.sun.shadow.mapSize.x);
    const snapX = Math.floor(focusPos.x / texelSize) * texelSize;
    const snapZ = Math.floor(focusPos.z / texelSize) * texelSize;
    this.tmpTarget.set(snapX, focusPos.y, snapZ);

    this.tmpDir.copy(weather.env.sunDir.value).normalize();
    // Keep sun shadow elevation above grazing angle so shadows don't stretch to infinity
    if (this.tmpDir.y < 0.16) {
      this.tmpDir.y = 0.16;
      this.tmpDir.normalize();
    }

    const sunDist = Math.max(95, this.shadowDistance * 1.45);
    this.sun.target.position.copy(this.tmpTarget);
    this.sun.position.copy(this.tmpTarget).addScaledVector(this.tmpDir, sunDist);
    this.sun.target.updateMatrixWorld();

    // Smart zero-lag shadow map update cadence
    if (this.sun.castShadow) {
      this.shadowFrame++;
      const moveSq =
        (focusPos.x - this.lastFocusX) ** 2 +
        (focusPos.y - this.lastFocusY) ** 2 +
        (focusPos.z - this.lastFocusZ) ** 2;
      const sunMove =
        Math.abs(this.tmpDir.x - this.lastSunX) +
        Math.abs(this.tmpDir.y - this.lastSunY) +
        Math.abs(this.tmpDir.z - this.lastSunZ);
      const stationary = dt === 0 || (moveSq < 0.0004 && sunMove < 0.0005);
      const diffusedStorm = (dark > 0.72 && cover > 0.85) || night > 0.82;
      const shouldUpdate =
        this.shadowDirty ||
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

    this.sun.color.copy(weather.env.sunColor.value);
    const sunClear = (1 - cover * 0.62) * (1 - dark * 0.55);
    // At night, moon provides subtle cool silver directional light
    const baseSun = night > 0.5 ? 0.45 * (1 - dark * 0.55) : 3.0 * Math.max(0.14, sunClear);
    this.sun.intensity = baseSun;

    // Sky/ground hemisphere ambient light
    this.skyCol.copy(weather.env.zenith.value).lerp(weather.env.sky.value, 0.5);
    this.groundCol
      .setRGB(0.28, 0.23, 0.15)
      .multiplyScalar((1 - weather.env.wet.value * 0.35) * (1 - night * 0.72));
    this.hemi.color.copy(this.skyCol);
    this.hemi.groundColor.copy(this.groundCol);
    this.hemi.intensity = (1.35 * (1 - dark * 0.42) * (1 - night * 0.68) + 0.12) + flash * 1.65;

    // Dynamic Lightning Directional Flash aligned to strike direction
    if (flash > 0.01) {
      this.flashLight.intensity = flash * 6.5;
      this.flashLight.target.position.copy(focusPos);
      this.flashLight.position.copy(weather.env.flashPos.value);
      this.flashLight.target.updateMatrixWorld();
    } else {
      this.flashLight.intensity = 0;
    }

    // Delta-gated IBL sky refresh: only updates when sky/sun/cover meaningfully shifts (never during flashes!)
    this.iblTimer += dt;
    const skyDelta =
      Math.abs(cover - this.lastIblCover) +
      Math.abs(dark - this.lastIblDark) +
      Math.abs(night - this.lastIblNight) +
      Math.abs(weather.env.sunDir.value.y - this.lastIblSunY);
    if (!this.envRT || (flash < 0.05 && this.iblTimer >= this.iblInterval && skyDelta > 0.05)) {
      this.iblTimer = 0;
      this.lastIblCover = cover;
      this.lastIblDark = dark;
      this.lastIblNight = night;
      this.lastIblSunY = weather.env.sunDir.value.y;
      this.refreshIBL(weather);
    }

    // Dynamic exposure reacts subtly to lightning flashes & storm gloom
    this.renderer.toneMappingExposure = weather.exposure + flash * 0.18;
  }

  dispose(): void {
    this.equirectRT.dispose();
    if (this.envRT) this.envRT.dispose();
    this.pmrem.dispose();
  }
}
