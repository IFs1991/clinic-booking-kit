// 教材の配布対象を限定する。作業ディレクトリや一時ファイルを丸ごと固めない。
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath, URL } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
process.chdir(root)
const rawGit = (...args: string[]) => execFileSync('git', args, {encoding: 'utf8'})
const git = (...args: string[]) => rawGit(...args).trim()
const files = [
  '.gitattributes', '.gitignore', '.nvmrc', '.github/workflows/check.yml',
  'README.md', 'CONTRIBUTING.md', 'LICENSE', 'package.json', 'clinic.json',
  'CHANGELOG.md', 'CODE_OF_CONDUCT.md', 'SECURITY.md',
  '.github/ISSUE_TEMPLATE/bug_report.yml', '.github/ISSUE_TEMPLATE/feature_request.yml',
  '.github/ISSUE_TEMPLATE/config.yml', '.github/pull_request_template.md',
  'scripts/demo.ts', 'scripts/local-db.ts', 'tests/tsconfig.json',
  'tests/demo.test.ts', 'tests/browser.ts', 'tests/browser-flow.ts',
  'docs/design.md', 'docs/workshop.md', 'docs/release.md', 'docs/対応環境.md',
  'index.html', 'public/style.css', 'public/hills.svg', 'public/mark.svg',
  'web/app.ts', 'web/tsconfig.json', 'tsconfig.json', 'package-lock.json',
  'src/access.ts', 'scripts/seats.ts', 'src/booking.ts', 'src/supabase.ts', 'src/worker.ts', 'scripts/package.ts',
  'scripts/worker-secrets.ts', 'scripts/tsconfig.json', '.dev.vars.example', 'vite.config.ts',
  'cloudflare.config.ts', 'supabase/config.toml',
  'supabase/migrations/20261219000000_create_clinic_bookings.sql',
  'supabase/migrations/20261219010000_workshop_scope.sql',
  'tests/access.test.ts', 'tests/booking.test.ts', 'tests/clinic.test.ts', 'tests/postgres.test.ts', 'tests/worker.test.ts',
  'tests/sql/booking.sql', 'tests/sql/concurrency.sh',
]

function build() {
  if (git('rev-parse', '--show-prefix') !== '') throw Error('教材のルートをGitリポジトリにしてください。')
  const commit = git('rev-parse', '--verify', 'HEAD')
  const pkg: unknown = JSON.parse(git('show', commit + ':package.json'))
  const version = pkg && typeof pkg === 'object' && 'version' in pkg ? pkg.version : null
  if (typeof version !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
    throw Error('package.json の version を 0.3.0 のように指定してください。')
  }
  const tag = 'v' + version
  const args = process.argv.slice(2)
  if (args.length > 1 || (args.length === 1 && args[0] !== tag)) {
    throw Error('タグ名は package.json に合わせて ' + tag + ' にしてください。')
  }
  if (git('status', '--porcelain', '--untracked-files=no')) {
    throw Error('追跡中のファイルに未コミットの変更があります。配布前に内容を確認してください。')
  }
  // -z で日本語・タブを含むファイル名を引用せずに読み取る。
  const tracked = rawGit('ls-tree', '-rz', '--full-tree', commit).split('\0').filter(Boolean)
  const actual = tracked.map(row => row.slice(row.indexOf('\t') + 1))
  const missing = files.filter(f => !actual.includes(f))
  const unexpected = actual.filter(f => !files.includes(f))
  if (missing.length || unexpected.length || tracked.some(row => !/^100(644|755) blob /.test(row))) {
    throw Error('配布対象に差異があります。通常ファイルと scripts/package.ts の一覧を確認してください。'
      + '\n不足: ' + missing.join(', ') + '\n未登録: ' + unexpected.join(', '))
  }
  const archive = 'clinic-booking-kit-' + tag + '.zip'
  mkdirSync('dist', {recursive:true})
  execFileSync('git', ['archive', '--format=zip', '--prefix=clinic-booking-kit/',
    '--output=dist/' + archive, commit, '--', ...files])
  const digest = createHash('sha256').update(readFileSync('dist/' + archive)).digest('hex')
  writeFileSync('dist/' + archive + '.sha256', digest + '  ' + archive + '\n')
  console.log('配布用ZIPを作成しました。 dist/' + archive)
}

try {
  build()
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
}
