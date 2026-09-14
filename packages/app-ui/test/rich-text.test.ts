// Jira 富文本净化单测：白名单标签保留、脚本/事件/内联样式一律剥离。
import { describe, expect, it } from "vitest";
import { looksLikeHtml, renderMarkdown, sanitizeJiraHtml } from "../src/rich-text";

describe("Jira HTML 识别", () => {
  it("识别 HTML 片段与纯文本", () => {
    expect(looksLikeHtml("<p>hello</p>")).toBe(true);
    expect(looksLikeHtml('<p style="x">a</p><br>')).toBe(true);
    expect(looksLikeHtml("1.桌面存在超过一屏内容的文件夹")).toBe(false);
    // 纯文本里出现比较符号不应误判成 HTML。
    expect(looksLikeHtml("a < b && c > d")).toBe(false);
    expect(looksLikeHtml("")).toBe(false);
  });
});

describe("Markdown 渲染", () => {
  it("将描述 Markdown 转成安全 HTML 结构", () => {
    const html = renderMarkdown("# 标题\n\n**重点**：启动失败。\n\n- 复现步骤");
    expect(html).toContain("<h1>标题</h1>");
    expect(html).toContain("<strong>重点</strong>");
    expect(html).toContain("<ul><li>复现步骤</li></ul>");
    expect(html).not.toContain("<script");
  });
});

describe("Jira HTML 净化", () => {
  it("保留结构标签并剥掉内联 style", () => {
    const { html } = sanitizeJiraHtml(
      '<p><span style="font-weight:bolder; color:#fff">DEFECT DESCRIPTION:</span></p>',
    );
    expect(html).toContain("<p>");
    expect(html).toContain("DEFECT DESCRIPTION:");
    expect(html).not.toContain("style=");
    expect(html).not.toContain("#fff");
  });

  it("剥掉 script/事件属性与 javascript: 链接", () => {
    const { html } = sanitizeJiraHtml(
      '<p onclick="steal()">x</p><script>alert(1)</script>' +
        '<img src="x" onerror="steal()"><a href="javascript:alert(1)">go</a>',
    );
    expect(html).not.toContain("script");
    expect(html).not.toContain("onclick");
    expect(html).not.toContain("onerror");
    expect(html).not.toContain("javascript:");
    expect(html).toContain("x");
  });

  it("图片保留受控占位，原始地址仅作为待主进程解析的数据属性", () => {
    const { html, images } = sanitizeJiraHtml(
      '<p><img src="https://jira.example.invalid/plugins/servlet/jeditor_file_provider?imgId=1&amp;fileName=a.jpg" alt="截图说明"></p>',
    );
    expect(html).toContain("<img");
    expect(html).toContain('src="data:image/gif;base64,');
    expect(html).toContain('data-mx-image-url="https://jira.example.invalid/plugins/servlet/jeditor_file_provider?imgId=1&amp;fileName=a.jpg"');
    expect(html).not.toContain('src="https://jira.example.invalid');
    expect(images).toEqual([
      expect.objectContaining({
        url: "https://jira.example.invalid/plugins/servlet/jeditor_file_provider?imgId=1&fileName=a.jpg",
        alt: "截图说明",
      }),
    ]);
  });

  it("外链补 target/rel，mailto 保留", () => {
    const { html } = sanitizeJiraHtml(
      '<a href="mailto:user@example.invalid">Email</a><a href="https://jira.example.invalid/browse/MX-1">MX-1</a>',
    );
    expect(html).toContain("mailto:user@example.invalid");
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
  });

  it("不放行 class，避免工单内容套用应用样式类", () => {
    const { html } = sanitizeJiraHtml('<p class="error-message">假的错误提示</p>');
    expect(html).not.toContain("class=");
    expect(html).toContain("假的错误提示");
  });

  it("保留表格与列表结构", () => {
    const { html } = sanitizeJiraHtml(
      "<table><tbody><tr><th>k</th><td>v</td></tr></tbody></table><ul><li>a</li></ul>",
    );
    expect(html).toContain("<table>");
    expect(html).toContain("<th>k</th>");
    expect(html).toContain("<li>a</li>");
  });

  it("报告被过滤的标签名", () => {
    const { removed } = sanitizeJiraHtml("<p>ok</p><script>x</script><iframe src='y'></iframe>");
    expect(removed).toContain("script");
    expect(removed).toContain("iframe");
    // 白名单内标签不进过滤名单。
    expect(removed).not.toContain("p");
  });

  it("正常描述不误报过滤（解析包装容器不计入）", () => {
    // DOMPurify 解析片段时会生成 html/head/body 包装节点，不能当成被过滤的不安全标签。
    const { removed } = sanitizeJiraHtml(
      '<p><b>LOG:</b></p><p style="margin:0">log ko time is 11.27</p>',
    );
    expect(removed).toEqual([]);
  });

  it("净化真实 Jira 描述：保留正文、去掉全部内联样式", () => {
    const real =
      '<p><span style="box-sizing:border-box; font-size:10.5pt; font-weight:bolder">DEFECT DESCRIPTION:</span></p>\n' +
      '<p style="box-sizing:border-box; margin-bottom:14px">Home screen grid从4*5更改为5*5后，文件夹的第二屏应用消失</p>\n' +
      '<p style="margin-bottom:14px">2.长按桌面空白处-&gt;<span style="float:none">点击Home settings</span></p>\n' +
      '<p><span class="image-wrap"><img src="https://jira.example.invalid/plugins/servlet/jeditor_file_provider?imgId=1&amp;fileName=p.jpg" alt="" class="je-pasted-image" style="border: 0px solid black;"></span></p>';
    const { html } = sanitizeJiraHtml(real);
    expect(html).toContain("Home screen grid从4*5更改为5*5后，文件夹的第二屏应用消失");
    expect(html).toContain("点击Home settings");
    // 转义实体正常还原为可读文本。
    expect(html).toContain("-&gt;");
    // 内嵌截图保留受控占位，真实图片必须经主进程鉴权替换。
    expect(html).toContain('data-mx-image-url="https://jira.example.invalid/plugins/servlet/jeditor_file_provider');
    expect(html).toContain("<img");
    expect(html).not.toContain("style=");
    expect(html).not.toContain("box-sizing");
  });
});
