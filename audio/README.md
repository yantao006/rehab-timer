# 口令素材

`voice.wav` 是全部口令拼成的一个文件（22.05 kHz、单声道、16-bit PCM），`voice.json` 记录每句的起点和时长。
页面只下载这一份素材，开始每一项前在浏览器里用 OfflineAudioContext 按排程把口令和提示音拼成一条连续音轨，交给唯一的 `<audio>` 元素播放。
提示音（升调、降调、嗒、和弦）在合成时即时生成，不需要素材文件。

`voice.m4a` 是同一份素材的 AAC 压缩副本（约 0.7 MB，WAV 约 5.5 MB），给慢网络用：页面先下它，解码长度和 `voice.json` 的 `samples` 差超过 20 毫秒就丢弃，改下 WAV，所以偏移永远对得上。两个文件同时由生成脚本写出，脚本还会用 ffmpeg 解码核对长度。
口令里数字类的（第几次、第几组、第几轮、休息多久）各有一句，覆盖训练参数的最大值；调整参数范围前先确认有对应口令。
构建把 `voice.json` 内联进页面，排程使用实测时长；`voice.json` 的 `version` 也用于让浏览器缓存失效。
构建还会算出 `voice.m4a` 和 `voice.wav` 的 SHA-256 一并内联：页面只采用与其中之一逐字节相同的文件，无论它来自下载、本机保存的副本，还是用户选取的声音包。
采用的文件按 `version` 存在浏览器的 IndexedDB（库名 `rehab-voice`），只保留一个版本；重新生成素材后旧副本自动失效，手机会重新下载一次。
`voice.m4a` 本身就是声音包，网络下载不下来的手机可以从文件加载它；没有单独的打包步骤。

## 当前素材

当前使用 macOS 自带的 Tingting（婷婷）语音，用 `say` 生成。
macOS 系统语音的输出只允许个人、非商业使用；这个计时器只供个人康复使用，使用者已确认继续用婷婷。
如果将来要用于其他场合，需要换成有商用许可的语音合成，或者真人录音（每句一个文件，文件名就是口令键名）。

## 重新生成

口令文本的唯一来源是 `src/core.js` 的 `VOICE_TEXT`。改了文本、换了音色或拿到录音后：

```sh
node scripts/generate-voice.mjs                          # macOS say，默认 Tingting
node scripts/generate-voice.mjs --voice Tingting --rate 180
node scripts/generate-voice.mjs --dir path/to/recordings # 每句 <键名>.wav|.m4a|.mp3|.aiff
npm run build
npm test
```

需要 `ffmpeg`。每句会去掉首尾静音、加 90 Hz 高通和 3 kHz 轻微提升（适配手机外放），响度统一到 −16 LUFS、峰值 −1.5 dBTP。
测试会检查每个口令都有素材、长度合理、“三二一”能放进一秒，以及所有口令在排程中不重叠、不跨过动作边界。

## 验收

自动测试只证明排程和文件正确，不证明人耳能听清。
真机验收：iPhone 外放放在 1.5 米外，开着电视，不熟悉项目的人能准确复述每句口令；锁屏后音轨继续播放。
