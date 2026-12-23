#!/usr/bin/env node
// easycast-phone skill 的 CLI 入口：输出 JSON，供模型读取并继续操作手机。
import { runCli } from '../../../lib/phone/cli.js'

process.exitCode = await runCli(process.argv.slice(2))
