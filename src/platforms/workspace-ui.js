'use strict';
// The file viewer and loopback workspace both use the host of their Chromium window.
const hostPlatform = navigator.userAgentData?.platform || navigator.platform;
const macWorkspace = /mac/i.test(hostPlatform);
window.WorkspacePlatform = {
  openShortcut: macWorkspace ? '⌘ O' : 'Ctrl O',
  videoPathExample: macWorkspace ? '/Users/用户名/实验数据/video.mp4' :
    /win/i.test(hostPlatform) ? 'C:\\实验数据\\video.mp4' : '/home/用户名/实验数据/video.mp4'
};
