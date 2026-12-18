import { existsSync, promises as fs } from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { douyinRuntimeDir } from './douyin.js'

const WIN = process.platform === 'win32'
const VENV_PYTHON = WIN ? ['Scripts', 'python.exe'] : ['bin', 'python']
const VENV_YUEYING = WIN ? ['Scripts', 'yueying.exe'] : ['bin', 'yueying']

function runStream(cmd, args, { env, cwd, onLog, timeoutMs = 45 * 60 * 1000 } = {}) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(cmd, args, {
        env: { ...process.env, ...(env || {}) },
        cwd,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (e) {
      resolve({ code: -1, stdout: '', stderr: String((e && e.message) || e) })
      return
    }
    let stdout = ''
    let stderr = ''
    let buf = ''
    let settled = false
    const timer = setTimeout(() => { try { child.kill() } catch {} }, timeoutMs)
    const emit = (chunk) => {
      const text = chunk.toString('utf8').replace(/\r/g, '')
      if (onLog) {
        buf += text
        let i
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trimEnd()
          buf = buf.slice(i + 1)
          if (line) onLog(line)
        }
      }
    }
    child.stdout.on('data', (d) => { stdout = (stdout + d.toString('utf8')).slice(-30000); emit(d) })
    child.stderr.on('data', (d) => { stderr = (stderr + d.toString('utf8')).slice(-30000); emit(d) })
    const finish = (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (onLog && buf.trim()) onLog(buf.trim())
      buf = ''
      resolve({ code: typeof code === 'number' ? code : -1, stdout, stderr })
    }
    child.on('error', (e) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code: -1, stdout, stderr: `${stderr}\n${(e && e.message) || e}`.trim() })
    })
    child.on('close', finish)
  })
}

async function probeVersion(cmd, prefixArgs) {
  const r = await runStream(cmd, [...prefixArgs, '-c', 'import sys; print("%d.%d" % sys.version_info[:2])'], { timeoutMs: 15000 })
  if (r.code !== 0) return null
  const m = String(r.stdout || '').trim().match(/^(\d+)\.(\d+)/m)
  if (!m) return null
  return [Number(m[1]), Number(m[2])]
}

async function findBasePython(reqLog) {
  const candidates = []
  if (process.env.DOUYIN_SETUP_PYTHON) candidates.push({ cmd: process.env.DOUYIN_SETUP_PYTHON, args: [] })
  if (WIN) {
    candidates.push({ cmd: 'py', args: ['-3.12'] })
    candidates.push({ cmd: 'py', args: ['-3.11'] })
    candidates.push({ cmd: 'py', args: ['-3.10'] })
    candidates.push({ cmd: 'python', args: [] })
    candidates.push({ cmd: 'python3', args: [] })
  } else {
    candidates.push({ cmd: 'python3', args: [] })
    candidates.push({ cmd: 'python', args: [] })
  }
  for (const c of candidates) {
    const v = await probeVersion(c.cmd, c.args)
    if (!v) continue
    const [maj, min] = v
    if (maj === 3 && min >= 10 && min <= 13) {
      reqLog && reqLog(`找到 Python ${maj}.${min}: ${c.cmd} ${c.args.join(' ')}`.trim())
      return c
    }
  }
  return null
}

async function findUv() {
  const candidates = [process.env.DOUYIN_UV_BIN, 'uv'].filter(Boolean)
  for (const cmd of candidates) {
    const r = await runStream(cmd, ['--version'], { timeoutMs: 15000 })
    if (r.code === 0) return { cmd, args: [] }
  }
  return null
}

async function hasNvidiaGpu() {
  try {
    const r = await runStream('nvidia-smi', ['--query-gpu=name', '--format=csv,noheader'], { timeoutMs: 15000 })
    return r.code === 0 && String(r.stdout || '').trim().length > 0
  } catch {
    return false
  }
}

export async function runDouyinSetup({ settings = {}, onLog = () => {} } = {}) {
  const log = (s) => { try { onLog(String(s)) } catch {} }
  const runtimeDir = douyinRuntimeDir(settings)
  const venvDir = join(runtimeDir, 'venv')
  const pyExe = join(venvDir, ...VENV_PYTHON)
  const yueyingExe = join(venvDir, ...VENV_YUEYING)

  log(`抖音运行环境目录：${runtimeDir}`)
  await fs.mkdir(runtimeDir, { recursive: true })

  const uv = await findUv()
  if (!existsSync(pyExe)) {
    if (uv) {
      log('用 uv 创建虚拟环境（Python 3.12，如本机没有会自动下载）…')
      const r = await runStream(uv.cmd, ['venv', venvDir, '--python', '3.12'], { onLog: log })
      if (r.code !== 0) throw new Error('创建虚拟环境失败（uv）。详见上方日志。')
    } else {
      const base = await findBasePython(log)
      if (!base) {
        throw new Error('未找到 Python 3.10–3.13，也没有 uv。请先安装 Python 3.12（https://www.python.org/downloads/）后点「重新安装」。')
      }
      log(`用 ${base.cmd} 创建虚拟环境…`)
      const r = await runStream(base.cmd, [...base.args, '-m', 'venv', venvDir], { onLog: log })
      if (r.code !== 0) throw new Error('创建虚拟环境失败（python -m venv）。详见上方日志。')
    }
  } else {
    log('虚拟环境已存在，跳过创建。')
  }
  if (!existsSync(pyExe)) throw new Error(`虚拟环境创建失败：找不到 ${pyExe}`)

  const gpu = await hasNvidiaGpu()
  log(gpu ? '检测到 NVIDIA 显卡：安装 yueying[cuda]（会下载较大的 CUDA 运行库）…' : '未检测到 NVIDIA 显卡：安装 CPU 版 yueying（转写会较慢）…')
  const packages = [
    ...(gpu ? ['yueying[cuda]'] : ['yueying']),
    'playwright',
    'rapidocr_onnxruntime',
    'opencv-python-headless',
    'jieba',
    'imageio-ffmpeg',
  ]
  const env = { PIP_DISABLE_PIP_VERSION_CHECK: '1', PYTHONUTF8: '1' }
  if (uv) {
    log('安装依赖（uv pip install）…')
    const r = await runStream(uv.cmd, ['pip', 'install', '--python', pyExe, ...packages], { env, onLog: log })
    if (r.code !== 0) throw new Error('依赖安装失败（uv pip install）。详见上方日志；如果是网络问题可设置 PIP_INDEX_URL / UV_INDEX_URL 镜像后重试。')
  } else {
    log('安装依赖（pip install，可能需要几分钟）…')
    const r = await runStream(pyExe, ['-m', 'pip', 'install', '--disable-pip-version-check', ...packages], { env, onLog: log })
    if (r.code !== 0) throw new Error('依赖安装失败（pip install）。详见上方日志；如果是网络问题可设置 PIP_INDEX_URL 镜像后重试。')
  }

  const verify = await runStream(pyExe, ['-c', 'import yueying, faster_whisper, playwright, rapidocr_onnxruntime, jieba, cv2; print("DEPS_OK")'], { env, timeoutMs: 120000 })
  if (verify.code !== 0 || !String(verify.stdout || '').includes('DEPS_OK')) {
    throw new Error('依赖自检失败（导入 yueying/faster_whisper/playwright/rapidocr/jieba/cv2）。详见上方日志。')
  }
  if (!existsSync(yueyingExe)) throw new Error(`找不到 yueying 可执行文件：${yueyingExe}`)

  try { await fs.mkdir(join(runtimeDir, 'edge-profile'), { recursive: true }) } catch {}
  log('安装完成！首次转写会自动下载语音模型 large-v3-turbo（约 1.6 GB）；若下载失败可设置环境变量 HF_ENDPOINT=https://hf-mirror.com 后重试。')
  return { ok: true, runtimeDir, python: pyExe }
}
