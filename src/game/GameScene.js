import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { KTX2Loader } from 'three/examples/jsm/loaders/KTX2Loader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';

export class GameScene {
  constructor(container, options = {}) {
    this.container = container;
    this.assetsPath = options.assetsPath ?? '/assets';
    this.weapons = options.weapons ?? ['pistol.glb', 'rifle.glb', 'shotgun.glb'];

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x12151c);
    this.scene.fog = new THREE.FogExp2(0x12151c, 0.025);

    this.camera = new THREE.PerspectiveCamera(
      60,
      container.clientWidth / Math.max(container.clientHeight, 1),
      0.1,
      250
    );
    this.camera.position.set(0, 3.2, 6.5);

    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.setSize(container.clientWidth, container.clientHeight);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    container.appendChild(this.renderer.domElement);

    this.clock = new THREE.Clock();
    this.keys = new Set();
    this.mixer = null;
    this.actions = new Map();
    this.activeAction = null;

    this.character = null;
    this.handSocket = null;
    this.weaponCache = new Map();
    this.currentWeapon = null;
    this.weaponIndex = 0;

    this.velocity = new THREE.Vector3();
    this.moveSpeed = 5.0;
    this.isBusy = false;
    this.recoilOffset = 0;
    this.disposed = false;

    this._setupLighting();
    this._setupLoader();
    this._bindEvents();
  }

  _setupLighting() {
    const hemi = new THREE.HemisphereLight(0xdbeafe, 0x1f2937, 1.1);
    this.scene.add(hemi);

    const dir = new THREE.DirectionalLight(0xffffff, 2.2);
    dir.position.set(10, 18, 12);
    dir.castShadow = true;
    dir.shadow.mapSize.set(2048, 2048);
    dir.shadow.camera.near = 1;
    dir.shadow.camera.far = 60;
    const d = 20;
    dir.shadow.camera.left = -d;
    dir.shadow.camera.right = d;
    dir.shadow.camera.top = d;
    dir.shadow.camera.bottom = -d;
    this.scene.add(dir);
  }

  _setupLoader() {
    this.loader = new GLTFLoader();
    this.loader.setMeshoptDecoder(MeshoptDecoder);

    const ktx2 = new KTX2Loader().detectSupport(this.renderer);
    this.loader.setKTX2Loader(ktx2);
  }

  async init() {
    await Promise.all([
      this._loadEnvironment(),
      this._loadCharacter(),
      this._preloadWeapons(),
    ]);

    this.equipWeapon(0);
    this._playAction('combat_guard', { loop: true });
    this._animate();
  }

  async _loadEnvironment() {
    const gltf = await this.loader.loadAsync(`${this.assetsPath}/environment.glb`);
    const env = gltf.scene;
    env.traverse((obj) => {
      if (obj.isMesh) {
        obj.castShadow = true;
        obj.receiveShadow = true;
      }
    });
    this.scene.add(env);
  }

  async _loadCharacter() {
    const gltf = await this.loader.loadAsync(`${this.assetsPath}/character.glb`);
    this.character = gltf.scene;
    this.character.traverse((obj) => {
      if (obj.isMesh) {
        obj.castShadow = true;
        obj.receiveShadow = true;
        obj.frustumCulled = false; // Safer for skinned RPM rigs
      }
    });
    this.scene.add(this.character);

    this.handSocket = this._findRightHandBone(this.character);

    this.mixer = new THREE.AnimationMixer(this.character);
    for (const clip of gltf.animations) {
      this.actions.set(clip.name, this.mixer.clipAction(clip));
    }

    this.mixer.addEventListener('finished', () => {
      this.isBusy = false;
      const next = this.keys.has('ShiftLeft') || this.keys.has('ShiftRight')
        ? 'combat_guard'
        : 'combat_guard';
      this._playAction(next, { loop: true });
    });
  }

  _findRightHandBone(root) {
    const candidates = [
      'RightHand',
      'mixamorigRightHand',
      'Wolf3D_RightHand',
      'hand_r',
      'Hand_R',
    ];
    let found = null;
    root.traverse((obj) => {
      if (found) return;
      if (candidates.some((n) => obj.name.toLowerCase().includes(n.toLowerCase()))) {
        found = obj;
      }
    });

    if (!found) {
      found = new THREE.Object3D();
      found.name = 'FallbackHandSocket';
      found.position.set(0.35, 1.25, 0.25);
      root.add(found);
    }
    return found;
  }

  async _preloadWeapons() {
    await Promise.all(
      this.weapons.map(async (file) => {
        const gltf = await this.loader.loadAsync(`${this.assetsPath}/${file}`);
        const root = gltf.scene;
        root.traverse((obj) => {
          if (obj.isMesh) {
            obj.castShadow = true;
            obj.receiveShadow = true;
          }
        });
        this.weaponCache.set(file, root);
      })
    );
  }

  equipWeapon(index) {
    if (!this.handSocket || this.weapons.length === 0) return;
    this.weaponIndex = (index + this.weapons.length) % this.weapons.length;
    const file = this.weapons[this.weaponIndex];
    const template = this.weaponCache.get(file);
    if (!template) return;

    if (this.currentWeapon) {
      this.handSocket.remove(this.currentWeapon);
    }

    const weapon = template.clone(true);
    // Tune grip alignment per weapon if needed
    weapon.position.set(0, 0, 0.08);
    weapon.rotation.set(0, Math.PI / 2, 0);
    this.handSocket.add(weapon);
    this.currentWeapon = weapon;
  }

  _playAction(name, { loop = false, fade = 0.15 } = {}) {
    const action = this.actions.get(name);
    if (!action || !this.mixer) return;

    action.reset();
    action.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, loop ? Infinity : 1);
    action.clampWhenFinished = !loop;
    action.fadeIn(fade).play();

    if (this.activeAction && this.activeAction !== action) {
      this.activeAction.fadeOut(fade);
    }
    this.activeAction = action;
  }

  triggerOneShot(name) {
    if (!this.actions.has(name) || this.isBusy) return;
    this.isBusy = true;
    this._playAction(name, { loop: false, fade: 0.08 });
  }

  fireWeapon() {
    this.recoilOffset = 0.14;
    // Hook raycast / projectile spawn from muzzle here
  }

  _bindEvents() {
    this._onKeyDown = (e) => {
      this.keys.add(e.code);
      if (e.code === 'KeyQ') this.equipWeapon(this.weaponIndex + 1);
      if (e.code === 'KeyC') this.triggerOneShot('slide');
      if (e.code === 'Space') this.triggerOneShot('dodge_roll');
      if (e.code === 'KeyF') {
        this.fireWeapon();
        this.triggerOneShot('jab');
      }
      if (e.code === 'KeyE') this.triggerOneShot('kick');
      if (e.code === 'KeyR') this.triggerOneShot('block_guard');
    };
    this._onKeyUp = (e) => this.keys.delete(e.code);
    this._onResize = () => {
      if (!this.container) return;
      const w = this.container.clientWidth;
      const h = Math.max(this.container.clientHeight, 1);
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(w, h);
    };

    window.addEventListener('keydown', this._onKeyDown);
    window.addEventListener('keyup', this._onKeyUp);
    window.addEventListener('resize', this._onResize);
  }

  _updateMovement(dt) {
    if (!this.character) return;

    const dir = new THREE.Vector3();
    if (this.keys.has('KeyW')) dir.z -= 1;
    if (this.keys.has('KeyS')) dir.z += 1;
    if (this.keys.has('KeyA')) dir.x -= 1;
    if (this.keys.has('KeyD')) dir.x += 1;

    if (dir.lengthSq() > 0) {
      dir.normalize();
      this.velocity.lerp(dir.multiplyScalar(this.moveSpeed), Math.min(1, dt * 12));
      const targetYaw = Math.atan2(this.velocity.x, this.velocity.z);
      const targetQuat = new THREE.Quaternion().setFromAxisAngle(
        new THREE.Vector3(0, 1, 0),
        targetYaw
      );
      this.character.quaternion.slerp(targetQuat, Math.min(1, dt * 10));
    } else {
      this.velocity.lerp(new THREE.Vector3(), Math.min(1, dt * 10));
    }

    this.character.position.addScaledVector(this.velocity, dt);

    if (this.currentWeapon) {
      this.recoilOffset = THREE.MathUtils.lerp(this.recoilOffset, 0, Math.min(1, dt * 18));
      this.currentWeapon.position.z = 0.08 - this.recoilOffset;
    }

    const camTarget = this.character.position.clone().add(new THREE.Vector3(0, 1.5, 0));
    const desiredCamPos = this.character.position.clone().add(new THREE.Vector3(0, 3.2, 6.2));
    this.camera.position.lerp(desiredCamPos, Math.min(1, dt * 6));
    this.camera.lookAt(camTarget);
  }

  _animate = () => {
    if (this.disposed) return;
    requestAnimationFrame(this._animate);

    const dt = Math.min(this.clock.getDelta(), 0.05);
    this.mixer?.update(dt);
    this._updateMovement(dt);
    this.renderer.render(this.scene, this.camera);
  };

  dispose() {
    this.disposed = true;
    window.removeEventListener('keydown', this._onKeyDown);
    window.removeEventListener('keyup', this._onKeyUp);
    window.removeEventListener('resize', this._onResize);
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }
}