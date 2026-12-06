// 为嵌入的 MeshCentral 网页调整颜色、间距和控件样式，使其与共享桌面工作台一致。页面结构和交互仍由 MeshCentral 管理。
export const managementTheme = `<style id="shared-desktop-management-theme">
:root {
  --sd-accent: #176b54;
  --sd-accent-dark: #10543f;
  --sd-ink: #223b34;
  --sd-muted: #75847d;
  --sd-line: #e2e8e3;
  --sd-soft: #edf6f0;
}
html, body {
  background: #f3f5f3 !important;
  color: var(--sd-ink) !important;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif !important;
}
body { font-size: 13px !important; }
#backgroundImage { opacity: .035 !important; }
#container {
  width: min(1440px, 100%) !important;
  min-width: 0 !important;
  max-width: none !important;
  border: 0 !important;
  background: transparent !important;
}
#masthead {
  height: 76px !important;
  padding: 0 32px !important;
  background: #fff !important;
  background-image: none !important;
  border-bottom: 1px solid var(--sd-line) !important;
  text-align: left !important;
  box-sizing: border-box !important;
}
#masthead .title {
  height: auto !important;
  padding: 25px 0 0 !important;
  color: var(--sd-ink) !important;
  font-size: 0 !important;
  font-family: inherit !important;
  font-weight: 650 !important;
  text-shadow: none !important;
}
#masthead .title::before {
  content: "共享桌面";
  font-size: 19px;
  letter-spacing: -.2px;
}
#masthead .title2 { display: none !important; }
#logoutControl { margin: 0 0 0 auto !important; padding: 29px 0 0 !important; }
#logoutControlSpan, #logoutControlSpan2, .logoncontrolspan, .logoncontrolspan2 { color: var(--sd-muted) !important; }
#logoutControl a, #logoutControlSpan a, #logoutControlSpan2 a { color: var(--sd-accent) !important; }
#topbar {
  height: 42px !important;
  background: var(--sd-accent) !important;
  border: 0 !important;
}
#MainMenuSpan, #MainSubMenuSpan, #MeshSubMenuSpan, #EventsSubMenuSpan, #UserSubMenuSpan, #UsersSubMenuSpan, #ServerSubMenuSpan, #MainMenuSpan table, #MainSubMenu table {
  background: transparent !important;
}
.style3, .style3x, .style3sel {
  height: 42px !important;
  color: #eaf5ef !important;
  background: transparent !important;
  font-weight: 550 !important;
  border: 0 !important;
  transition: background .15s, color .15s;
}
.style3x:hover, .style3x.fullselect, .style3x.semiselect, .style3sel {
  color: #fff !important;
  background: #10543f !important;
}
#column_l {
  min-height: calc(100vh - 118px) !important;
  padding: 28px 32px 44px !important;
  background: transparent !important;
  overflow: visible !important;
}
#centralTable { max-width: 1120px; margin: 0 auto; }
#loginpanel, #createpanel, #resetpanel, #tokenpanel, #resettokenpanel, #resetpasswordpanel, #checkemailpanel, #waitpushpanel {
  width: min(440px, calc(100vw - 48px)) !important;
  padding: 30px !important;
  color: var(--sd-ink) !important;
  background: #fff !important;
  border: 1px solid var(--sd-line) !important;
  border-radius: 18px !important;
  box-shadow: 0 12px 40px #183a2c0d !important;
}
#logincell > div[style*="font-size:46px"] {
  padding: 0 0 18px !important;
  color: var(--sd-ink) !important;
  font-size: 0 !important;
  font-family: inherit !important;
  text-shadow: none !important;
}
#logincell > div[style*="font-size:46px"]::before {
  content: "设备管理";
  font-size: 28px;
  font-weight: 650;
  letter-spacing: -.5px;
}
#loginpanel table, #createpanel table, #resetpanel table, #tokenpanel table { width: 100% !important; }
#loginpanel input, #createpanel input, #resetpanel input, #tokenpanel input, #loginpanel select, #createpanel select {
  width: 100% !important;
  min-height: 42px !important;
  padding: 10px 12px !important;
  color: var(--sd-ink) !important;
  background: #fff !important;
  border: 1px solid var(--sd-line) !important;
  border-radius: 8px !important;
  box-shadow: none !important;
}
#loginpanel input:focus, #createpanel input:focus, #resetpanel input:focus {
  outline: 2px solid #21896630 !important;
  border-color: #58a185 !important;
}
#loginButton, #createButton, #resetButton, #tokenOkButton, #resetTokenOkButton, #resetPassButton {
  min-height: 42px !important;
  color: #fff !important;
  background: var(--sd-accent) !important;
  border: 1px solid var(--sd-accent) !important;
  border-radius: 8px !important;
  font-weight: 600 !important;
  cursor: pointer !important;
}
#loginButton:hover, #createButton:hover, #resetButton:hover, #tokenOkButton:hover, #resetTokenOkButton:hover, #resetPassButton:hover { background: var(--sd-accent-dark) !important; }
a { color: var(--sd-accent) !important; }
input, select, textarea, button { font-family: inherit !important; }
button, input[type=button], input[type=submit] { border-radius: 8px !important; }
table { border-color: var(--sd-line); }
.ui-dialog, .dialog { border-radius: 12px !important; }
@media (max-width: 760px) {
  #masthead { padding: 0 16px !important; }
  #column_l { padding: 20px 14px 32px !important; }
  #topbar { overflow-x: auto !important; }
  .topbar_td { min-width: 86px !important; }
}
</style>`;
