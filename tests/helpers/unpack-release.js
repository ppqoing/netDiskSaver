import {execFile} from 'node:child_process';
import {mkdir} from 'node:fs/promises';
import {promisify} from 'node:util';

// 测试只展开自己创建的发布包；用系统解包器，不依赖 PowerShell 脚本模块或本机执行策略。
export async function unpackRelease(archive,dir) {
  await mkdir(dir);
  await promisify(execFile)('tar.exe',['-xf',archive,'-C',dir]);
}
