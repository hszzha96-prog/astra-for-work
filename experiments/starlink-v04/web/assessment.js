/* Explicit human-confirmed business placement. No automatic scoring or source writes. */
(function (root) {
  'use strict';
  const SECTORS = [
    { key: 'job', label: '岗位联动', angle: 0, description: '具体求职行动、岗位与个人材料的匹配' },
    { key: 'jd', label: '岗位库', angle: 30, description: '岗位信息、JD 要求与职位资料' },
    { key: 'evidence', label: '个人材料', angle: 330, description: '简历证据、经历素材与个人材料' },
    { key: 'study', label: '学习', angle: 90, description: '课程、阅读、练习与学习产出' },
    { key: 'creative', label: '创意', angle: 180, description: '摄影、设计、影像与创作交付' },
    { key: 'life', label: '生活', angle: 270, description: '生活安排与日常事项' },
    { key: 'tools', label: '工具与工作流', angle: 225, description: '工具、接口、程序与工作流程' },
  ];
  const URGENCY = ['无明确时限', '本周', '两天内', '今天必须 / 已逾明确截止'];
  const IMPACT = ['低', '一般', '重要', '当前核心目标'];
  const BLOCKING = ['不阻塞', '阻塞下一步'];
  let active = null;
  let instance = 0;

  function node(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }
  function button(text, className, handler) {
    const element = node('button', className, text);
    element.type = 'button';
    if (handler) element.addEventListener('click', handler);
    return element;
  }
  function uniqueKey() {
    if (root.crypto && typeof root.crypto.randomUUID === 'function') return root.crypto.randomUUID();
    const bytes = new Uint8Array(24);
    root.crypto.getRandomValues(bytes);
    return Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
  }
  function validChoice(value, max) {
    return Number.isInteger(value) && value >= 0 && value <= max;
  }

  async function open(task, context) {
    context = context || {};
    if (!task || !task.sourceTaskId || !task.contentHash || !context.sourceId) {
      throw new Error('请先载入一条有来源记录的任务，再打开确认向导。');
    }
    if (active) {
      if (active.saving()) {
        active.focus();
        return null;
      }
      active.close();
    }
    const invocation = ++instance;
    const id = name => 'assessment-' + invocation + '-' + name;
    const prior = task.visualAssessment || context.visualAssessment || null;
    const previous = prior && (prior.latest || prior);
    const sourceMode = context.mode || (task.source && task.source.kind === 'simulation' ? 'simulation' : 'real');
    // GET view flattens latest and supplies annotationRevision; POST returns a
    // record whose revision is at the root. Accept both without losing updates.
    const expectedRevision = prior && Number.isInteger(prior.annotationRevision) ? prior.annotationRevision :
      prior && Number.isInteger(prior.revision) ? prior.revision : 0;
    const values = {
      deliverable: previous && typeof previous.deliverable === 'string' ? previous.deliverable : '',
      sector: previous && SECTORS.some(s => s.key === previous.sector) ? previous.sector : null,
      u: previous && validChoice(previous.u, 3) ? previous.u : null,
      i: previous && validChoice(previous.i, 3) ? previous.i : null,
      b: previous && validChoice(previous.b, 1) ? previous.b : null,
      goal: previous && typeof previous.goal === 'string' ? previous.goal : '',
      blockedNextStep: previous && typeof previous.blockedNextStep === 'string' ? previous.blockedNextStep : '',
      notes: previous && typeof previous.notes === 'string' ? previous.notes : '',
    };
    const returnFocus = document.activeElement;
    const dialog = node('dialog', 'assessment-dialog');
    dialog.setAttribute('aria-labelledby', id('title'));
    dialog.setAttribute('aria-describedby', id('intro'));
    const shell = node('div', 'assessment-shell');
    const heading = node('div', 'assessment-heading');
    const headingText = node('div');
    headingText.append(node('p', 'assessment-kicker', '人工确认 · 业务排轨'));
    const title = node('h2', '', expectedRevision ? '更新这条任务的业务排轨' : '确认这条任务怎样进入星图');
    title.id = id('title');
    title.tabIndex = -1;
    headingText.append(title);
    const closeButton = button('关闭', 'assessment-close', () => finish(null));
    closeButton.setAttribute('aria-label', '关闭确认向导，不保存');
    heading.append(headingText, closeButton);
    const taskTitle = node('p', 'assessment-task', task.title || task.sourceTaskId);
    const intro = node('p', 'assessment-intro', '由你说明交付物、选择分类和评分。这里不会根据标题、截止日期或完成状态替你判断。');
    intro.id = id('intro');
    const progress = node('ol', 'assessment-progress');
    progress.setAttribute('aria-label', '确认进度');
    const progressItems = ['交付物与分类', '业务评分', '复核并确认'].map((label, index) => {
      const item = node('li', '', (index + 1) + ' · ' + label);
      progress.append(item);
      return item;
    });
    const body = node('div', 'assessment-body');
    const panels = [node('section', 'assessment-step'), node('section', 'assessment-step'), node('section', 'assessment-step')];
    panels.forEach(panel => body.append(panel));
    const status = node('p', 'assessment-status');
    status.id = id('status');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    const footer = node('div', 'assessment-footer');
    const previousButton = button('上一步', 'assessment-secondary', () => changeStep(step - 1));
    const nextButton = button('下一步', 'assessment-primary', next);
    const saveButton = button('确认并保存业务排轨', 'assessment-primary', save);
    saveButton.disabled = true;
    footer.append(previousButton, nextButton, saveButton);
    shell.append(heading, taskTitle, intro, progress, body, status, footer);
    dialog.append(shell);
    document.body.append(dialog);
    const fields = {};
    const controls = [];
    let step = 0;
    let saving = false;
    let stale = false;
    let closed = false;
    let requestKey = null;
    let requestFingerprint = null;
    let resolveResult;
    const result = new Promise(resolve => { resolveResult = resolve; });

    function notify(message, isError) {
      status.textContent = message || '';
      status.classList.toggle('assessment-error', Boolean(isError));
      status.setAttribute('role', isError ? 'alert' : 'status');
    }
    function changed() {
      confirmInput.checked = false;
      saveButton.disabled = true;
      if (!stale) notify('');
    }
    function textField(parent, key, label, help, maxLength, multiline) {
      const wrapper = node('div', 'assessment-field');
      const labelNode = node('label', '', label);
      const input = node(multiline ? 'textarea' : 'input', 'assessment-input');
      input.id = id(key);
      if (!multiline) input.type = 'text';
      else input.rows = key === 'notes' ? 3 : 2;
      input.maxLength = maxLength;
      input.value = values[key];
      labelNode.htmlFor = input.id;
      const helpNode = node('p', 'assessment-help', help);
      helpNode.id = id(key + '-help');
      input.setAttribute('aria-describedby', helpNode.id);
      input.addEventListener('input', () => { values[key] = input.value; changed(); });
      wrapper.append(labelNode, helpNode, input);
      parent.append(wrapper);
      fields[key] = input;
      controls.push(input);
      return wrapper;
    }
    function choiceGroup(parent, key, label, options, value) {
      const fieldset = node('fieldset', 'assessment-choices');
      fieldset.id = id(key + '-group');
      fieldset.append(node('legend', '', label));
      const grid = node('div', 'assessment-choice-grid');
      options.forEach((option, index) => {
        const wrapper = node('label', 'assessment-choice');
        const input = node('input');
        input.type = 'radio';
        input.name = id(key);
        input.value = String(option.value);
        input.checked = value !== null && value === option.value;
        input.id = id(key + '-' + index);
        const text = node('span');
        text.append(node('strong', '', option.label));
        if (option.description) text.append(node('small', '', option.description));
        wrapper.append(input, text);
        input.addEventListener('change', () => {
          if (!input.checked) return;
          values[key] = option.value;
          updateConditionalFields();
          changed();
        });
        controls.push(input);
        grid.append(wrapper);
      });
      fieldset.append(grid);
      parent.append(fieldset);
      return fieldset;
    }

    panels[0].append(node('h3', '', '这次要完成什么？'));
    textField(panels[0], 'deliverable', '预期交付物（必填）', '写出本次完成后能够看到、检查或交付的结果。', 1000, true);
    const sectorGroup = choiceGroup(panels[0], 'sector', '由你选择所属分类（必选）', SECTORS.map(sector => ({
      value: sector.key, label: sector.label, description: sector.description,
    })), values.sector);
    panels[1].append(node('h3', '', '按现在的情况，逐项选择'));
    panels[1].append(node('p', 'assessment-help', '每项都需要你明确选择，包括 0；数字越高，候选轨道越靠近太阳。这是业务排序规则。'));
    const urgencyGroup = choiceGroup(panels[1], 'u', '紧迫程度 U', URGENCY.map((label, value) => ({ value, label: value + ' · ' + label })), values.u);
    const impactGroup = choiceGroup(panels[1], 'i', '目标影响 I', IMPACT.map((label, value) => ({ value, label: value + ' · ' + label })), values.i);
    const goalField = textField(panels[1], 'goal', '关联的目标（I > 0 时必填）', '说明这项交付物服务哪个目标，便于以后复核你的判断。', 2000, true);
    const blockingGroup = choiceGroup(panels[1], 'b', '是否阻塞下一步 B', BLOCKING.map((label, value) => ({ value, label: value + ' · ' + label })), values.b);
    const blockedField = textField(panels[1], 'blockedNextStep', '被阻塞的下一步（B = 1 时必填）', '写明哪一步需要等这项任务完成后才能继续。', 2000, true);
    textField(panels[1], 'notes', '判断补充（选填）', '可记录本次判断的依据、范围或其他说明。', 4000, true);
    panels[2].append(node('h3', '', '检查本次确认的结果'));
    const review = node('dl', 'assessment-review');
    const calculation = node('div', 'assessment-calculation');
    calculation.setAttribute('aria-live', 'polite');
    const boundary = node('div', 'assessment-boundary');
    boundary.append(node('strong', '', '这是现在确认的业务排轨。'));
    boundary.append(node('p', '', '保存时间记录的是你现在的确认时间，不会倒填到任务创建时。源首次科研评分保持原样；原本缺失的仍保持缺失。这次确认不作为独立盲标，不用于科研成绩、MAE 或模型预测准确率。'));
    boundary.append(node('p', '', '只保存在本机独立记录中，不修改 zzz to do 的任务、状态或排序。'));
    const confirmLabel = node('label', 'assessment-confirm');
    const confirmInput = node('input');
    confirmInput.type = 'checkbox';
    confirmInput.id = id('confirmed');
    confirmInput.checked = false;
    confirmInput.addEventListener('change', () => { saveButton.disabled = !confirmInput.checked || saving || stale; });
    confirmLabel.append(confirmInput, node('span', '', '我已检查交付物、分类和三个评分，确认以这组选择进行本次业务排轨。'));
    controls.push(confirmInput);
    panels[2].append(review, calculation, boundary, confirmLabel);

    function updateConditionalFields() {
      goalField.hidden = !(values.i !== null && values.i > 0);
      fields.goal.required = values.i !== null && values.i > 0;
      blockedField.hidden = values.b !== 1;
      fields.blockedNextStep.required = values.b === 1;
    }
    function invalid(message, target) {
      notify(message, true);
      const focusTarget = target && (target.matches('fieldset') ? target.querySelector('input') : target);
      if (focusTarget) focusTarget.focus();
      return false;
    }
    function validate(number) {
      if (number === 0) {
        if (!values.deliverable.trim()) return invalid('请先写出这次任务的预期交付物。', fields.deliverable);
        if (!SECTORS.some(sector => sector.key === values.sector)) return invalid('请选择一个分类；系统不会替你推测。', sectorGroup);
      }
      if (number === 1) {
        if (!validChoice(values.u, 3)) return invalid('请选择紧迫程度 U，包含 0 在内都需要明确选择。', urgencyGroup);
        if (!validChoice(values.i, 3)) return invalid('请选择目标影响 I。', impactGroup);
        if (values.i > 0 && !values.goal.trim()) return invalid('目标影响大于 0 时，请说明关联的目标。', fields.goal);
        if (!validChoice(values.b, 1)) return invalid('请选择是否阻塞下一步 B。', blockingGroup);
        if (values.b === 1 && !values.blockedNextStep.trim()) return invalid('选择阻塞时，请写明被阻塞的下一步。', fields.blockedNextStep);
      }
      return true;
    }
    function reviewRow(label, value) {
      review.append(node('dt', '', label), node('dd', '', value));
    }
    function updateReview() {
      const sector = SECTORS.find(item => item.key === values.sector);
      review.replaceChildren();
      reviewRow('任务', task.title || task.sourceTaskId);
      reviewRow('交付物', values.deliverable.trim());
      reviewRow('分类', sector ? sector.label : '尚未选择');
      reviewRow('紧迫程度 U', values.u + ' · ' + URGENCY[values.u]);
      reviewRow('目标影响 I', values.i + ' · ' + IMPACT[values.i]);
      if (values.i > 0) reviewRow('关联目标', values.goal.trim());
      reviewRow('阻塞程度 B', values.b + ' · ' + BLOCKING[values.b]);
      if (values.b === 1) reviewRow('被阻塞的下一步', values.blockedNextStep.trim());
      if (values.notes.trim()) reviewRow('补充说明', values.notes.trim());
      calculation.replaceChildren();
      const orbit = 8 - (values.u + values.i + values.b);
      calculation.append(node('strong', '', '候选 B · 第 ' + orbit + ' 层轨道'));
      calculation.append(node('p', 'assessment-formula', 'R_B = 8 − (U + I + B) = 8 − (' + values.u + ' + ' + values.i + ' + ' + values.b + ') = ' + orbit));
      calculation.append(node('p', '', '第 1 层最靠近太阳，第 8 层最远。分类方位：' + (sector ? sector.label + ' ' + sector.angle + '°' : '尚未选择') + '；这是星图内固定的分类角度，不是真实天体方向。'));
    }
    function changeStep(nextStep) {
      if (saving || nextStep < 0 || nextStep > 2) return;
      step = nextStep;
      confirmInput.checked = false;
      saveButton.disabled = true;
      if (!stale) notify('');
      panels.forEach((panel, index) => { panel.hidden = index !== step; });
      progressItems.forEach((item, index) => {
        if (index === step) item.setAttribute('aria-current', 'step');
        else item.removeAttribute('aria-current');
      });
      previousButton.hidden = step === 0;
      nextButton.hidden = step === 2;
      saveButton.hidden = step !== 2;
      if (step === 2) updateReview();
      body.scrollTop = 0;
      const focusTarget = panels[step].querySelector('textarea,input,h3');
      if (focusTarget) {
        if (focusTarget.tagName === 'H3') focusTarget.tabIndex = -1;
        focusTarget.focus();
      }
    }
    function next() {
      if (validate(step)) changeStep(step + 1);
    }
    function setBusy(value) {
      saving = value;
      dialog.setAttribute('aria-busy', String(value));
      controls.forEach(control => { control.disabled = value; });
      closeButton.disabled = value;
      previousButton.disabled = value;
      nextButton.disabled = value;
      saveButton.disabled = value || !confirmInput.checked || stale;
      saveButton.textContent = value ? '正在保存本机记录…' : '确认并保存业务排轨';
    }
    function finish(annotation) {
      if (saving || closed) return;
      closed = true;
      if (dialog.open) dialog.close();
      dialog.remove();
      if (active && active.dialog === dialog) active = null;
      if (returnFocus && returnFocus.isConnected && typeof returnFocus.focus === 'function') returnFocus.focus();
      resolveResult(annotation);
    }
    async function save() {
      if (saving || stale || step !== 2 || !confirmInput.checked) return;
      if (!validate(0) || !validate(1)) return;
      const assessment = {
        deliverable: values.deliverable.trim(), sector: values.sector,
        u: values.u, i: values.i, b: values.b,
        goal: values.i > 0 ? values.goal.trim() : '',
        blockedNextStep: values.b === 1 ? values.blockedNextStep.trim() : '',
        notes: values.notes.trim(),
      };
      const request = {
        mode: sourceMode, sourceId: context.sourceId, sourceTaskId: task.sourceTaskId,
        expectedContentHash: task.contentHash, expectedRevision,
        confirmed: true, assessment,
      };
      const fingerprint = JSON.stringify(request);
      try {
        if (fingerprint !== requestFingerprint) {
          requestKey = uniqueKey();
          requestFingerprint = fingerprint;
        }
        request.idempotencyKey = requestKey;
        setBusy(true);
        notify('正在保存你明确确认的本机业务排轨。');
        const response = await fetch('/api/annotations', {
          method: 'POST', cache: 'no-store', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', 'X-Starlink-Local': '1' },
          body: JSON.stringify(request),
        });
        let data;
        try { data = await response.json(); }
        catch (_) { throw new Error('本机服务返回了无法读取的结果。表单已保留；可再次点击保存重试。'); }
        if (!response.ok) {
          if (response.status === 409) {
            stale = true;
            throw new Error('任务或本机确认记录已发生变化，暂不能保存这份旧表单。请关闭向导、刷新任务，再重新打开核对。' + (data.error ? ' ' + data.error : ''));
          }
          throw new Error(data.error || '本机保存未完成，表单已保留，请检查后重试。');
        }
        if (!data.annotation) throw new Error('保存响应缺少确认记录。请关闭向导并刷新任务，核实结果后再编辑。');
        notify('业务排轨已保存到本机。源首次科研评分未改变。');
        setBusy(false);
        if (typeof context.onSaved === 'function') {
          try { await context.onSaved(data.annotation); }
          catch (_) { /* The write succeeded; caller can refresh its view independently. */ }
        }
        finish(data.annotation);
      } catch (error) {
        setBusy(false);
        notify(error && error.message ? error.message : '本机保存未完成，表单已保留。', true);
      }
    }
    dialog.addEventListener('cancel', event => {
      event.preventDefault();
      if (saving) notify('你已确认保存，正在等待本机服务返回结果。');
      else finish(null);
    });
    dialog.addEventListener('keydown', event => {
      // There is no form submission. Enter in a text input must not save.
      if (event.key === 'Enter' && event.target.tagName === 'INPUT' && event.target.type === 'text') event.preventDefault();
    });
    active = { dialog, close: () => finish(null), saving: () => saving, focus: () => title.focus() };
    updateConditionalFields();
    dialog.showModal();
    changeStep(0);
    return result;
  }

  root.AssessmentUI = Object.freeze({ open });
})(window);
