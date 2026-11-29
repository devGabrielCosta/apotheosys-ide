import { Disposable } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import { mainWindow } from '../../../../base/browser/window.js';
import { ipcRenderer } from '../../../../base/parts/sandbox/electron-browser/globals.js';
import { IpcRendererEvent } from '../../../../base/parts/sandbox/electron-browser/electronTypes.js';
import { Range } from '../../../../editor/common/core/range.js';
import { IBulkEditService, ResourceTextEdit } from '../../../../editor/browser/services/bulkEditService.js';
import { ICodeEditorService } from '../../../../editor/browser/services/codeEditorService.js';
import { ITextModelService } from '../../../../editor/common/services/resolverService.js';
import { CommandsRegistry, ICommandService } from '../../../../platform/commands/common/commands.js';
import { INativeHostService } from '../../../../platform/native/common/native.js';
import { ConfigurationTarget, IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { Extensions as ConfigurationExtensions, IConfigurationRegistry } from '../../../../platform/configuration/common/configurationRegistry.js';
import { IMarkerService, MarkerSeverity } from '../../../../platform/markers/common/markers.js';
import { INotificationService, Severity } from '../../../../platform/notification/common/notification.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { IEditorIdentifier } from '../../../common/editor.js';
import { ViewContainerLocation } from '../../../common/views.js';
import { ACTIVE_GROUP, IEditorService, SIDE_GROUP } from '../../../services/editor/common/editorService.js';
import { IEditorGroupsService } from '../../../services/editor/common/editorGroupsService.js';
import { IWorkbenchLayoutService, Parts, Position, positionToString } from '../../../services/layout/browser/layoutService.js';
import { IExtensionService } from '../../../services/extensions/common/extensions.js';
import { IPaneCompositePartService } from '../../../services/panecomposite/browser/panecomposite.js';
import { IStatusbarService, StatusbarAlignment } from '../../../services/statusbar/browser/statusbar.js';
import { IWorkbenchThemeService } from '../../../services/themes/common/workbenchThemeService.js';
import { IViewsService } from '../../../services/views/common/viewsService.js';
import { getStateLabel, IConfig, IDebugService } from '../../debug/common/debug.js';
import { ITerminalInstance, ITerminalService } from '../../terminal/browser/terminal.js';
import { IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { ILifecycleService, ShutdownReason } from '../../../services/lifecycle/common/lifecycle.js';

Registry.as<IConfigurationRegistry>(ConfigurationExtensions.Configuration).registerDefaultConfigurations([{
	overrides: {
		'workbench.colorTheme': 'Apotheosys Dark',
		'workbench.preferredDarkColorTheme': 'Apotheosys Dark',
		'workbench.iconTheme': 'vs-seti',
		'workbench.activityBar.location': 'top',
		'workbench.secondarySideBar.defaultVisibility': 'visible',
		'workbench.startupEditor': 'none',
		'workbench.tips.enabled': false,
		'workbench.enableExperiments': false,
		'workbench.welcomePage.walkthroughs.openOnInstall': false,
		'workbench.editor.empty.hint': 'hidden',
		'workbench.layoutControl.enabled': true,
		'workbench.list.smoothScrolling': true,
		'workbench.tree.indent': 14,
		'workbench.editor.dragToOpenWindow': true,
		'workbench.editor.scrollToSwitchTabs': true,
		'workbench.editor.showTabs': 'multiple',
		'workbench.editor.tabSizing': 'shrink',
		'workbench.editor.dropIntoEditor.enabled': true,
		'workbench.editor.splitInGroupLayout': 'horizontal',
		'workbench.view.alwaysShowHeaderActions': true,
		'workbench.panel.opensMaximized': 'never',
		'workbench.sash.size': 6,
		'workbench.sash.hoverDelay': 80,
		'window.commandCenter': true,
		'window.titleBarStyle': 'custom',
		'window.dialogStyle': 'custom',
		'window.controlsStyle': 'native',
		'editor.fontFamily': "'Cascadia Code', Consolas, 'Courier New', monospace",
		'editor.fontLigatures': true,
		'editor.fontSize': 14,
		'editor.lineHeight': 1.6,
		'editor.smoothScrolling': true,
		'editor.cursorBlinking': 'smooth',
		'editor.cursorSmoothCaretAnimation': 'on',
		'editor.minimap.enabled': false,
		'editor.stickyScroll.enabled': true,
		'editor.guides.bracketPairs': 'active',
		'editor.renderLineHighlight': 'all',
		'editor.padding.top': 8,
		'terminal.integrated.smoothScrolling': true,
		'terminal.integrated.cursorBlinking': true,
		'chat.disableAIFeatures': true,
		'telemetry.telemetryLevel': 'off',
		'update.mode': 'none',
		'security.workspace.trust.enabled': false,
		'security.workspace.trust.startupPrompt': 'never',
		'extensions.ignoreRecommendations': true,
		'workbench.settings.enableNaturalLanguageSearch': false
	}
}]);

const APOTHEOSYS_VIEW_CONTAINER_ID = 'workbench.view.extension.apotheosys';
const BUILTIN_CHAT_CONTAINER_ID = 'workbench.panel.chat';

const REQUEST_CHANNEL = 'vscode:apotheosys-ide-request';
const RESPONSE_CHANNEL = 'vscode:apotheosys-ide-response';

interface IIdeRequestMessage {
	readonly id: string;
	readonly action: string;
	readonly params?: Record<string, unknown>;
}

interface IRawTextEdit {
	readonly range?: {
		readonly startLineNumber?: number;
		readonly startColumn?: number;
		readonly endLineNumber?: number;
		readonly endColumn?: number;
		readonly startLine?: number;
		readonly endLine?: number;
	};
	readonly startLineNumber?: number;
	readonly startLine?: number;
	readonly startColumn?: number;
	readonly endLineNumber?: number;
	readonly endLine?: number;
	readonly endColumn?: number;
	readonly text: string;
}

class ApotheosysIdeContribution extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.apotheosysIde';

	private readonly ipcListener: (event: IpcRendererEvent, ...args: unknown[]) => void;

	constructor(
		@IWorkbenchLayoutService private readonly layoutService: IWorkbenchLayoutService,
		@IViewsService private readonly viewsService: IViewsService,
		@IEditorService private readonly editorService: IEditorService,
		@IEditorGroupsService private readonly editorGroupsService: IEditorGroupsService,
		@ICodeEditorService private readonly codeEditorService: ICodeEditorService,
		@IBulkEditService private readonly bulkEditService: IBulkEditService,
		@ITextModelService private readonly textModelService: ITextModelService,
		@IMarkerService private readonly markerService: IMarkerService,
		@ITerminalService private readonly terminalService: ITerminalService,
		@IDebugService private readonly debugService: IDebugService,
		@ICommandService private readonly commandService: ICommandService,
		@IConfigurationService private readonly configurationService: IConfigurationService,
		@IWorkbenchThemeService private readonly themeService: IWorkbenchThemeService,
		@INotificationService private readonly notificationService: INotificationService,
		@IStatusbarService private readonly statusbarService: IStatusbarService,
		@IWorkspaceContextService private readonly workspaceContextService: IWorkspaceContextService,
		@IExtensionService private readonly extensionService: IExtensionService,
		@IPaneCompositePartService private readonly paneCompositeService: IPaneCompositePartService
	) {
		super();

		this._register(this.statusbarService.addEntry(
			{
				name: 'Apotheosys IDE',
				text: '$(sparkle) Apotheosys IDE',
				ariaLabel: 'Apotheosys IDE ativo',
				tooltip: 'Controle nativo da Apotheosys IDE ativo',
				kind: 'prominent'
			},
			'apotheosys.ide.status',
			StatusbarAlignment.LEFT,
			100
		));

		this.ipcListener = (_event: IpcRendererEvent, rawMessage: unknown) => {
			void this.handleMessage(rawMessage as IIdeRequestMessage);
		};

		ipcRenderer.on(REQUEST_CHANNEL, this.ipcListener);
		this._register({
			dispose: () => {
				ipcRenderer.removeListener(REQUEST_CHANNEL, this.ipcListener);
			}
		});

		void this.focusApotheosysPanel();
	}

	private async focusApotheosysPanel(): Promise<void> {
		await this.extensionService.whenInstalledExtensionsRegistered();
		if (!this.layoutService.isVisible(Parts.AUXILIARYBAR_PART)) {
			return;
		}
		const active = this.paneCompositeService.getActivePaneComposite(ViewContainerLocation.AuxiliaryBar)?.getId();
		if (active && active !== BUILTIN_CHAT_CONTAINER_ID) {
			return;
		}
		await this.viewsService.openViewContainer(APOTHEOSYS_VIEW_CONTAINER_ID, false);
	}

	private async handleMessage(message: IIdeRequestMessage): Promise<void> {
		if (!message || typeof message.id !== 'string' || typeof message.action !== 'string') {
			return;
		}
		const params = (message.params && typeof message.params === 'object') ? message.params : {};
		try {
			const result = await this.dispatch(message.action, params);
			const safeResult = result === undefined ? null : JSON.parse(JSON.stringify(result));
			ipcRenderer.send(RESPONSE_CHANNEL, { id: message.id, ok: true, result: safeResult });
		} catch (err) {
			const error = err instanceof Error ? err.message : String(err);
			ipcRenderer.send(RESPONSE_CHANNEL, { id: message.id, ok: false, error });
		}
	}

	private async dispatch(action: string, params: Record<string, unknown>): Promise<unknown> {
		switch (action) {
			case 'ide_state': return this.getIdeState();
			case 'ide_layout': return this.controlLayout(params);
			case 'ide_editor_open': return this.openEditor(params);
			case 'ide_editor_read': return this.readEditor(params);
			case 'ide_editor_edit': return this.editEditor(params);
			case 'ide_editor_diff': return this.openDiff(params);
			case 'ide_editor_close': return this.closeEditor(params);
			case 'ide_diagnostics': return this.getDiagnostics(params);
			case 'ide_terminal_create': return this.createTerminal(params);
			case 'ide_terminal_run': return this.runTerminalCommand(params);
			case 'ide_terminal_list': return this.listTerminals();
			case 'ide_terminal_kill': return this.killTerminal(params);
			case 'ide_debug_start': return this.startDebug(params);
			case 'ide_debug_stop': return this.stopDebug(params);
			case 'ide_debug_breakpoints': return this.manageBreakpoints(params);
			case 'ide_command': return this.executeCommand(params);
			case 'ide_config_get': return this.getConfig(params);
			case 'ide_config_set': return this.setConfig(params);
			case 'ide_theme': return this.manageTheme(params);
			case 'ide_notify': return this.showNotification(params);
			case 'layout.listPresets': return this.commandService.executeCommand('apotheosys.layout.listPresets');
			case 'layout.applyPreset': return this.commandService.executeCommand('apotheosys.layout.applyPreset', params);
			case 'layout.applyCustom': return this.commandService.executeCommand('apotheosys.layout.applyCustom', params);
			case 'layout.moveEditorToNewWindow': return this.moveEditorToNewWindow();
			default:
				throw new Error(`Acao nao suportada: ${action}`);
		}
	}

	private resolveUri(value: unknown): URI {
		if (typeof value !== 'string' || !value.trim()) {
			throw new Error('Caminho ou URI obrigatorio');
		}
		const trimmed = value.trim();
		if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
			return URI.parse(trimmed);
		}
		return URI.file(trimmed);
	}

	private resolvePart(name: string): Parts {
		switch (name.toLowerCase()) {
			case 'sidebar':
			case 'primarysidebar':
				return Parts.SIDEBAR_PART;
			case 'auxiliarybar':
			case 'secondarysidebar':
				return Parts.AUXILIARYBAR_PART;
			case 'panel':
				return Parts.PANEL_PART;
			case 'statusbar':
				return Parts.STATUSBAR_PART;
			case 'activitybar':
				return Parts.ACTIVITYBAR_PART;
			case 'titlebar':
				return Parts.TITLEBAR_PART;
			case 'editor':
				return Parts.EDITOR_PART;
			default:
				throw new Error(`Parte de layout desconhecida: ${name}`);
		}
	}

	private resolvePosition(name: string): Position {
		switch (name.toLowerCase()) {
			case 'left': return Position.LEFT;
			case 'right': return Position.RIGHT;
			case 'top': return Position.TOP;
			case 'bottom': return Position.BOTTOM;
			default:
				throw new Error(`Posicao desconhecida: ${name}`);
		}
	}

	private getLayoutSnapshot(): Record<string, unknown> {
		return {
			sidebarVisible: this.layoutService.isVisible(Parts.SIDEBAR_PART, mainWindow),
			auxiliaryBarVisible: this.layoutService.isVisible(Parts.AUXILIARYBAR_PART, mainWindow),
			panelVisible: this.layoutService.isVisible(Parts.PANEL_PART, mainWindow),
			statusBarVisible: this.layoutService.isVisible(Parts.STATUSBAR_PART, mainWindow),
			activityBarVisible: this.layoutService.isVisible(Parts.ACTIVITYBAR_PART, mainWindow),
			titleBarVisible: this.layoutService.isVisible(Parts.TITLEBAR_PART, mainWindow),
			editorVisible: this.layoutService.isVisible(Parts.EDITOR_PART, mainWindow),
			panelPosition: positionToString(this.layoutService.getPanelPosition()),
			sideBarPosition: positionToString(this.layoutService.getSideBarPosition()),
			panelMaximized: this.layoutService.isPanelMaximized(),
			auxiliaryBarMaximized: this.layoutService.isAuxiliaryBarMaximized(),
			centeredLayout: this.layoutService.isMainEditorLayoutCentered()
		};
	}

	private getIdeState(): Record<string, unknown> {
		const workspace = this.workspaceContextService.getWorkspace();
		const activeEditor = this.editorService.activeEditor;
		const activeCodeEditor = this.codeEditorService.getFocusedCodeEditor() ?? this.codeEditorService.getActiveCodeEditor();
		const activeSelection = activeCodeEditor?.getSelection();
		const colorTheme = this.themeService.getColorTheme();
		const debugModel = this.debugService.getModel();
		const markerStats = this.markerService.getStatistics();

		return {
			workspace: {
				id: workspace.id,
				folders: workspace.folders.map(folder => ({
					name: folder.name,
					uri: folder.uri.toString(),
					fsPath: folder.uri.fsPath
				}))
			},
			layout: this.getLayoutSnapshot(),
			activeEditor: activeEditor ? {
				name: activeEditor.getName(),
				resource: activeEditor.resource?.toString(),
				fsPath: activeEditor.resource?.fsPath,
				dirty: activeEditor.isDirty(),
				languageId: this.editorService.activeTextEditorLanguageId,
				selection: activeSelection ? {
					startLineNumber: activeSelection.startLineNumber,
					startColumn: activeSelection.startColumn,
					endLineNumber: activeSelection.endLineNumber,
					endColumn: activeSelection.endColumn
				} : undefined
			} : null,
			editorGroups: this.editorGroupsService.groups.map(group => ({
				id: group.id,
				index: group.index,
				active: group.id === this.editorGroupsService.activeGroup.id,
				activeEditor: group.activeEditor?.resource?.toString() ?? group.activeEditor?.getName() ?? null,
				count: group.count
			})),
			terminals: this.terminalService.instances.map(instance => this.serializeTerminal(instance)),
			debug: {
				state: getStateLabel(this.debugService.state),
				sessions: debugModel.getSessions().map(session => ({
					id: session.getId(),
					label: session.getLabel(),
					type: session.configuration.type,
					state: getStateLabel(session.state)
				})),
				breakpointCount: debugModel.getBreakpoints().length
			},
			diagnostics: {
				errors: markerStats.errors,
				warnings: markerStats.warnings,
				infos: markerStats.infos,
				unknowns: markerStats.unknowns
			},
			theme: {
				id: colorTheme.id,
				label: colorTheme.label,
				settingsId: colorTheme.settingsId
			}
		};
	}

	private async controlLayout(params: Record<string, unknown>): Promise<Record<string, unknown>> {
		if (typeof params['part'] === 'string') {
			const part = this.resolvePart(params['part']);
			if (typeof params['visible'] === 'boolean') {
				this.layoutService.setPartHidden(!params['visible'], part);
			} else if (params['toggle'] === true) {
				const currentlyVisible = this.layoutService.isVisible(part, mainWindow);
				this.layoutService.setPartHidden(currentlyVisible, part);
			}
			if (params['focus'] === true) {
				this.layoutService.focusPart(part, mainWindow);
			}
			if (params['size'] && typeof params['size'] === 'object') {
				const size = params['size'] as { width?: number; height?: number };
				const current = this.layoutService.getSize(part);
				this.layoutService.setSize(part, {
					width: typeof size.width === 'number' ? size.width : current.width,
					height: typeof size.height === 'number' ? size.height : current.height
				});
			}
		}

		if (typeof params['panelPosition'] === 'string') {
			this.layoutService.setPanelPosition(this.resolvePosition(params['panelPosition']));
		}

		if (params['toggleMaximizedPanel'] === true) {
			this.layoutService.toggleMaximizedPanel();
		} else if (typeof params['maximizePanel'] === 'boolean') {
			if (this.layoutService.isPanelMaximized() !== params['maximizePanel']) {
				this.layoutService.toggleMaximizedPanel();
			}
		}

		if (params['toggleZenMode'] === true) {
			this.layoutService.toggleZenMode();
		}

		if (typeof params['centeredLayout'] === 'boolean') {
			this.layoutService.centerMainEditorLayout(params['centeredLayout']);
		}

		if (typeof params['viewId'] === 'string') {
			if (params['close'] === true) {
				this.viewsService.closeView(params['viewId']);
			} else {
				await this.viewsService.openView(params['viewId'], params['focus'] !== false);
			}
		}

		if (typeof params['viewContainerId'] === 'string') {
			if (params['close'] === true) {
				this.viewsService.closeViewContainer(params['viewContainerId']);
			} else {
				await this.viewsService.openViewContainer(params['viewContainerId'], params['focus'] !== false);
			}
		}

		return this.getLayoutSnapshot();
	}

	private async openEditor(params: Record<string, unknown>): Promise<Record<string, unknown>> {
		const resource = this.resolveUri(params['uri'] ?? params['path']);
		const line = typeof params['line'] === 'number' ? params['line'] : undefined;
		const column = typeof params['column'] === 'number' ? params['column'] : 1;
		const endLine = typeof params['endLine'] === 'number' ? params['endLine'] : undefined;
		const endColumn = typeof params['endColumn'] === 'number' ? params['endColumn'] : undefined;
		const group = params['sideBySide'] === true ? SIDE_GROUP : ACTIVE_GROUP;

		const pane = await this.editorService.openEditor({
			resource,
			options: {
				preserveFocus: params['preserveFocus'] === true,
				pinned: params['pinned'] === true,
				selection: line ? {
					startLineNumber: line,
					startColumn: column,
					endLineNumber: endLine ?? line,
					endColumn: endColumn ?? column
				} : undefined
			}
		}, group);

		return {
			opened: Boolean(pane),
			resource: resource.toString(),
			fsPath: resource.fsPath
		};
	}

	private async readEditor(params: Record<string, unknown>): Promise<Record<string, unknown>> {
		const explicitTarget = params['uri'] ?? params['path'];
		const startLine = typeof params['startLine'] === 'number' ? Math.max(1, params['startLine']) : undefined;
		const endLine = typeof params['endLine'] === 'number' ? Math.max(1, params['endLine']) : undefined;

		if (explicitTarget) {
			const resource = this.resolveUri(explicitTarget);
			const ref = await this.textModelService.createModelReference(resource);
			try {
				const model = ref.object.textEditorModel;
				const lineCount = model.getLineCount();
				const content = (startLine !== undefined || endLine !== undefined)
					? model.getValueInRange(new Range(
						startLine ?? 1,
						1,
						Math.min(endLine ?? lineCount, lineCount),
						model.getLineMaxColumn(Math.min(endLine ?? lineCount, lineCount))
					))
					: model.getValue();
				return {
					resource: resource.toString(),
					fsPath: resource.fsPath,
					languageId: model.getLanguageId(),
					lineCount,
					content
				};
			} finally {
				ref.dispose();
			}
		}

		const codeEditor = this.codeEditorService.getFocusedCodeEditor() ?? this.codeEditorService.getActiveCodeEditor();
		const model = codeEditor?.getModel();
		if (!codeEditor || !model) {
			throw new Error('Nenhum editor de texto ativo');
		}
		const lineCount = model.getLineCount();
		const selection = codeEditor.getSelection();
		const content = (startLine !== undefined || endLine !== undefined)
			? model.getValueInRange(new Range(
				startLine ?? 1,
				1,
				Math.min(endLine ?? lineCount, lineCount),
				model.getLineMaxColumn(Math.min(endLine ?? lineCount, lineCount))
			))
			: model.getValue();

		return {
			resource: model.uri.toString(),
			fsPath: model.uri.fsPath,
			languageId: model.getLanguageId(),
			lineCount,
			content,
			selection: selection ? {
				startLineNumber: selection.startLineNumber,
				startColumn: selection.startColumn,
				endLineNumber: selection.endLineNumber,
				endColumn: selection.endColumn
			} : undefined
		};
	}

	private async editEditor(params: Record<string, unknown>): Promise<Record<string, unknown>> {
		const targetRaw = params['uri'] ?? params['path'];
		const activeResource = this.editorService.activeEditor?.resource;
		const resource = targetRaw ? this.resolveUri(targetRaw) : activeResource;
		if (!resource) {
			throw new Error('Informe path ou uri, ou abra um editor ativo');
		}

		const resourceEdits: ResourceTextEdit[] = [];

		if (typeof params['content'] === 'string') {
			const ref = await this.textModelService.createModelReference(resource);
			try {
				const model = ref.object.textEditorModel;
				const fullRange = model.getFullModelRange();
				resourceEdits.push(new ResourceTextEdit(resource, {
					range: fullRange,
					text: params['content']
				}));
			} finally {
				ref.dispose();
			}
		} else if (Array.isArray(params['edits'])) {
			for (const raw of params['edits'] as IRawTextEdit[]) {
				const r = raw.range ?? raw;
				const startLineNumber = r.startLineNumber ?? r.startLine ?? 1;
				const startColumn = r.startColumn ?? 1;
				const endLineNumber = r.endLineNumber ?? r.endLine ?? startLineNumber;
				const endColumn = r.endColumn ?? startColumn;
				resourceEdits.push(new ResourceTextEdit(resource, {
					range: new Range(startLineNumber, startColumn, endLineNumber, endColumn),
					text: String(raw.text ?? '')
				}));
			}
		} else if (typeof params['text'] === 'string') {
			const startLineNumber = typeof params['startLine'] === 'number' ? params['startLine'] : 1;
			const startColumn = typeof params['startColumn'] === 'number' ? params['startColumn'] : 1;
			const endLineNumber = typeof params['endLine'] === 'number' ? params['endLine'] : startLineNumber;
			const endColumn = typeof params['endColumn'] === 'number' ? params['endColumn'] : startColumn;
			resourceEdits.push(new ResourceTextEdit(resource, {
				range: new Range(startLineNumber, startColumn, endLineNumber, endColumn),
				text: params['text']
			}));
		} else {
			throw new Error('Informe content, edits ou text para aplicar edicao');
		}

		const result = await this.bulkEditService.apply(resourceEdits, {
			label: 'Apotheosys IDE Edit'
		});

		if (params['save'] === true) {
			const matches = this.editorService.findEditors(resource);
			if (matches.length > 0) {
				await this.editorService.save(matches);
			}
		}

		return {
			applied: result.isApplied,
			ariaSummary: result.ariaSummary,
			resource: resource.toString(),
			fsPath: resource.fsPath
		};
	}

	private async openDiff(params: Record<string, unknown>): Promise<Record<string, unknown>> {
		const original = this.resolveUri(params['original'] ?? params['originalUri'] ?? params['originalPath']);
		const modified = this.resolveUri(params['modified'] ?? params['modifiedUri'] ?? params['modifiedPath']);
		const label = typeof params['label'] === 'string' ? params['label'] : undefined;
		const group = params['sideBySide'] === true ? SIDE_GROUP : ACTIVE_GROUP;

		const pane = await this.editorService.openEditor({
			original: { resource: original },
			modified: { resource: modified },
			label
		}, group);

		return {
			opened: Boolean(pane),
			original: original.toString(),
			modified: modified.toString()
		};
	}

	private async closeEditor(params: Record<string, unknown>): Promise<Record<string, unknown>> {
		const force = params['force'] === true;

		if (params['all'] === true) {
			const allIdentifiers: IEditorIdentifier[] = [];
			for (const group of this.editorGroupsService.groups) {
				for (const editor of group.editors) {
					allIdentifiers.push({ editor, groupId: group.id });
				}
			}
			await this.editorService.closeEditors(allIdentifiers, { force });
			return { closedCount: allIdentifiers.length };
		}

		const targetRaw = params['uri'] ?? params['path'];
		if (targetRaw) {
			const resource = this.resolveUri(targetRaw);
			const matches = this.editorService.findEditors(resource);
			await this.editorService.closeEditors(matches, { force });
			return { closedCount: matches.length, resource: resource.toString() };
		}

		const activeGroup = this.editorGroupsService.activeGroup;
		if (!activeGroup.activeEditor) {
			return { closedCount: 0 };
		}
		await this.editorService.closeEditor({ editor: activeGroup.activeEditor, groupId: activeGroup.id }, { force });
		return { closedCount: 1 };
	}

	private getDiagnostics(params: Record<string, unknown>): Record<string, unknown> {
		const targetRaw = params['uri'] ?? params['path'];
		const resource = targetRaw ? this.resolveUri(targetRaw) : undefined;
		const take = typeof params['take'] === 'number' ? params['take'] : 200;
		let severities: number | undefined;

		if (typeof params['severity'] === 'string') {
			switch (params['severity'].toLowerCase()) {
				case 'error': severities = MarkerSeverity.Error; break;
				case 'warning': severities = MarkerSeverity.Warning; break;
				case 'info': severities = MarkerSeverity.Info; break;
				case 'hint': severities = MarkerSeverity.Hint; break;
			}
		}

		const markers = this.markerService.read({ resource, severities, take });
		const stats = this.markerService.getStatistics();
		return {
			statistics: {
				errors: stats.errors,
				warnings: stats.warnings,
				infos: stats.infos,
				unknowns: stats.unknowns
			},
			markers: markers.map(m => ({
				owner: m.owner,
				resource: m.resource.toString(),
				fsPath: m.resource.fsPath,
				severity: MarkerSeverity.toString(m.severity) || String(m.severity),
				message: m.message,
				source: m.source,
				code: typeof m.code === 'string' ? m.code : m.code?.value,
				startLineNumber: m.startLineNumber,
				startColumn: m.startColumn,
				endLineNumber: m.endLineNumber,
				endColumn: m.endColumn
			}))
		};
	}

	private serializeTerminal(instance: ITerminalInstance): Record<string, unknown> {
		return {
			id: instance.instanceId,
			title: instance.title,
			processId: instance.processId,
			cwd: instance.cwd ?? instance.initialCwd,
			active: instance === this.terminalService.activeInstance,
			hasChildProcesses: instance.hasChildProcesses,
			exitCode: instance.exitCode
		};
	}

	private findTerminal(params: Record<string, unknown>): ITerminalInstance | undefined {
		if (typeof params['id'] === 'number') {
			return this.terminalService.getInstanceFromId(params['id']);
		}
		if (typeof params['name'] === 'string') {
			const needle = params['name'].toLowerCase();
			return this.terminalService.instances.find(t => t.title.toLowerCase() === needle);
		}
		return this.terminalService.activeInstance;
	}

	private async createTerminal(params: Record<string, unknown>): Promise<Record<string, unknown>> {
		const name = typeof params['name'] === 'string' ? params['name'] : undefined;
		const cwd = typeof params['cwd'] === 'string' ? params['cwd'] : undefined;
		const executable = typeof params['shellPath'] === 'string' ? params['shellPath'] : undefined;
		const args = Array.isArray(params['shellArgs']) ? params['shellArgs'].map(String) : undefined;

		const visible = params['show'] === true || params['reveal'] === true;
		const instance = await this.terminalService.createTerminal({
			config: { name, executable, args, cwd, hideFromUser: !visible },
			cwd
		});

		if (visible) {
			await this.terminalService.revealTerminal(instance, params['focus'] !== true);
		}

		return this.serializeTerminal(instance);
	}

	private async runTerminalCommand(params: Record<string, unknown>): Promise<Record<string, unknown>> {
		const command = typeof params['command'] === 'string'
			? params['command']
			: (typeof params['text'] === 'string' ? params['text'] : '');
		if (!command) {
			throw new Error('Parametro command obrigatorio');
		}

		const visible = params['show'] === true || params['reveal'] === true;
		const name = typeof params['name'] === 'string' ? params['name'] : 'Apotheosys';
		let instance = this.findTerminal({ ...params, name });
		if (!instance) {
			const cwd = typeof params['cwd'] === 'string' ? params['cwd'] : undefined;
			instance = await this.terminalService.createTerminal({
				config: { name, cwd, hideFromUser: !visible },
				cwd
			});
		}

		if (visible) {
			await this.terminalService.revealTerminal(instance, params['focus'] !== true);
		}

		const execute = params['execute'] !== false;
		await instance.sendText(command, execute);

		return {
			...this.serializeTerminal(instance),
			command,
			executed: execute
		};
	}

	private listTerminals(): Record<string, unknown> {
		return {
			terminals: this.terminalService.instances.map(instance => this.serializeTerminal(instance))
		};
	}

	private async killTerminal(params: Record<string, unknown>): Promise<Record<string, unknown>> {
		if (params['all'] === true) {
			const all = [...this.terminalService.instances];
			for (const instance of all) {
				await this.terminalService.safeDisposeTerminal(instance);
			}
			return { killedCount: all.length };
		}

		const target = this.findTerminal(params);
		if (!target) {
			throw new Error('Terminal nao encontrado');
		}
		const id = target.instanceId;
		await this.terminalService.safeDisposeTerminal(target);
		return { killedId: id };
	}

	private async startDebug(params: Record<string, unknown>): Promise<Record<string, unknown>> {
		const configManager = this.debugService.getConfigurationManager();
		let launch = configManager.selectedConfiguration.launch;

		if (typeof params['folder'] === 'string') {
			const folderUri = this.resolveUri(params['folder']);
			launch = configManager.getLaunch(folderUri) ?? launch;
		} else if (!launch) {
			const launches = configManager.getLaunches();
			launch = launches[0];
		}

		const configOrName = (params['config'] && typeof params['config'] === 'object')
			? (params['config'] as IConfig)
			: (typeof params['name'] === 'string' ? params['name'] : undefined);

		const started = await this.debugService.startDebugging(launch, configOrName, {
			noDebug: params['noDebug'] === true
		});

		return {
			started,
			state: getStateLabel(this.debugService.state)
		};
	}

	private async stopDebug(params: Record<string, unknown>): Promise<Record<string, unknown>> {
		const disconnect = params['disconnect'] === true;
		const sessionId = typeof params['sessionId'] === 'string' ? params['sessionId'] : undefined;
		const session = sessionId ? this.debugService.getModel().getSession(sessionId) : undefined;
		await this.debugService.stopSession(session, disconnect);
		return {
			stopped: true,
			state: getStateLabel(this.debugService.state)
		};
	}

	private async manageBreakpoints(params: Record<string, unknown>): Promise<Record<string, unknown>> {
		const op = String(params['op'] ?? 'list');
		const model = this.debugService.getModel();

		const serialize = () => model.getBreakpoints().map(bp => ({
			id: bp.getId(),
			uri: bp.uri.toString(),
			fsPath: bp.uri.fsPath,
			lineNumber: bp.lineNumber,
			column: bp.column,
			enabled: bp.enabled,
			verified: bp.verified,
			condition: bp.condition,
			hitCondition: bp.hitCondition,
			logMessage: bp.logMessage
		}));

		switch (op) {
			case 'list':
				return { breakpoints: serialize() };
			case 'add': {
				const uri = this.resolveUri(params['uri'] ?? params['path']);
				const lineNumber = typeof params['line'] === 'number'
					? params['line']
					: (typeof params['lineNumber'] === 'number' ? params['lineNumber'] : undefined);
				if (!lineNumber) {
					throw new Error('Parametro line ou lineNumber obrigatorio');
				}
				const added = await this.debugService.addBreakpoints(uri, [{
					lineNumber,
					column: typeof params['column'] === 'number' ? params['column'] : undefined,
					enabled: params['enabled'] !== false,
					condition: typeof params['condition'] === 'string' ? params['condition'] : undefined,
					hitCondition: typeof params['hitCondition'] === 'string' ? params['hitCondition'] : undefined,
					logMessage: typeof params['logMessage'] === 'string' ? params['logMessage'] : undefined
				}]);
				return {
					addedCount: added.length,
					breakpoints: serialize()
				};
			}
			case 'remove': {
				if (typeof params['id'] === 'string') {
					await this.debugService.removeBreakpoints(params['id']);
				} else if (Array.isArray(params['ids'])) {
					await this.debugService.removeBreakpoints(params['ids'].map(String));
				} else if (params['uri'] ?? params['path']) {
					const uri = this.resolveUri(params['uri'] ?? params['path']);
					const line = typeof params['line'] === 'number'
						? params['line']
						: (typeof params['lineNumber'] === 'number' ? params['lineNumber'] : undefined);
					const matching = model.getBreakpoints({ uri, lineNumber: line });
					await this.debugService.removeBreakpoints(matching.map(bp => bp.getId()));
				} else {
					throw new Error('Informe id, ids ou path para remover breakpoints');
				}
				return { breakpoints: serialize() };
			}
			case 'clear': {
				await this.debugService.removeBreakpoints();
				return { breakpoints: [] };
			}
			case 'enable':
			case 'disable': {
				const enable = op === 'enable';
				const id = typeof params['id'] === 'string' ? params['id'] : undefined;
				const target = id ? model.getBreakpoints().find(bp => bp.getId() === id) : undefined;
				await this.debugService.enableOrDisableBreakpoints(enable, target);
				return { breakpoints: serialize() };
			}
			default:
				throw new Error(`Operacao de breakpoint desconhecida: ${op}`);
		}
	}

	private async executeCommand(params: Record<string, unknown>): Promise<Record<string, unknown>> {
		const commandId = typeof params['command'] === 'string'
			? params['command']
			: (typeof params['id'] === 'string' ? params['id'] : '');
		if (!commandId) {
			throw new Error('Parametro command obrigatorio');
		}
		const args = Array.isArray(params['args']) ? params['args'] : [];
		const result = await this.commandService.executeCommand(commandId, ...args);
		return { command: commandId, result };
	}

	private getConfig(params: Record<string, unknown>): Record<string, unknown> {
		const key = typeof params['key'] === 'string' ? params['key'] : '';
		if (!key) {
			throw new Error('Parametro key obrigatorio');
		}
		const inspected = this.configurationService.inspect(key);
		return {
			key,
			value: this.configurationService.getValue(key),
			defaultValue: inspected.defaultValue,
			userValue: inspected.userValue,
			workspaceValue: inspected.workspaceValue
		};
	}

	private async setConfig(params: Record<string, unknown>): Promise<Record<string, unknown>> {
		const key = typeof params['key'] === 'string' ? params['key'] : '';
		if (!key) {
			throw new Error('Parametro key obrigatorio');
		}
		const targetName = String(params['target'] ?? 'user').toLowerCase();
		let target: ConfigurationTarget = ConfigurationTarget.USER;
		if (targetName === 'workspace') {
			target = ConfigurationTarget.WORKSPACE;
		} else if (targetName === 'application') {
			target = ConfigurationTarget.APPLICATION;
		} else if (targetName === 'memory') {
			target = ConfigurationTarget.MEMORY;
		}

		await this.configurationService.updateValue(key, params['value'], target);
		return {
			key,
			target: targetName,
			value: this.configurationService.getValue(key)
		};
	}

	private async manageTheme(params: Record<string, unknown>): Promise<Record<string, unknown>> {
		if (params['op'] === 'list' || params['list'] === true) {
			const themes = await this.themeService.getColorThemes();
			const current = this.themeService.getColorTheme();
			return {
				current: {
					id: current.id,
					label: current.label,
					settingsId: current.settingsId
				},
				themes: themes.map(t => ({
					id: t.id,
					label: t.label,
					settingsId: t.settingsId
				}))
			};
		}

		const requested = typeof params['theme'] === 'string'
			? params['theme']
			: (typeof params['themeId'] === 'string' ? params['themeId'] : undefined);

		if (requested) {
			const themes = await this.themeService.getColorThemes();
			const lower = requested.toLowerCase();
			const match = themes.find(t =>
				t.id === requested
				|| t.settingsId === requested
				|| t.label === requested
				|| t.label.toLowerCase() === lower
				|| t.settingsId.toLowerCase() === lower
			);
			await this.themeService.setColorTheme(match ?? requested, 'auto');
		}

		const current = this.themeService.getColorTheme();
		return {
			id: current.id,
			label: current.label,
			settingsId: current.settingsId
		};
	}

	private async moveEditorToNewWindow(): Promise<Record<string, unknown>> {
		const activeEditor = this.editorService.activeEditor;
		if (!activeEditor) {
			throw new Error('Nenhum editor ativo para destacar');
		}
		const name = activeEditor.getName();
		const resource = activeEditor.resource?.toString();
		await this.commandService.executeCommand('workbench.action.moveEditorToNewWindow');
		return { moved: true, name, resource: resource ?? null };
	}

	private showNotification(params: Record<string, unknown>): Record<string, unknown> {
		const message = typeof params['message'] === 'string' ? params['message'] : '';
		if (!message) {
			throw new Error('Parametro message obrigatorio');
		}
		const level = String(params['severity'] ?? params['level'] ?? 'info').toLowerCase();
		let severity = Severity.Info;
		if (level === 'warning' || level === 'warn') {
			severity = Severity.Warning;
		} else if (level === 'error') {
			severity = Severity.Error;
		}

		this.notificationService.notify({
			severity,
			message
		});

		return { notified: true, severity: level, message };
	}
}

registerWorkbenchContribution2(
	ApotheosysIdeContribution.ID,
	ApotheosysIdeContribution,
	WorkbenchPhase.AfterRestored
);

class ApotheosysShutdownGuard extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.apotheosysShutdownGuard';

	constructor(
		@ILifecycleService lifecycleService: ILifecycleService,
		@IDialogService private readonly dialogService: IDialogService,
		@IContextKeyService private readonly contextKeyService: IContextKeyService,
		@IExtensionService extensionService: IExtensionService
	) {
		super();
		this._register(lifecycleService.onBeforeShutdown(e => {
			if (this.runningCount() > 0) {
				const verb = e.reason === ShutdownReason.RELOAD ? 'recarregar' : e.reason === ShutdownReason.QUIT ? 'sair' : e.reason === ShutdownReason.LOAD ? 'trocar de pasta' : 'fechar';
				e.veto(this.confirmStop(verb), 'veto.apotheosys');
			}
		}));
		this._register(extensionService.onWillStop(e => {
			const n = this.runningCount();
			if (n > 0) {
				e.veto(this.confirmStop('reiniciar as extensões'), 'Você escolheu deixar a I.A. do Apotheosys rodando.');
			}
		}));
	}

	private runningCount(): number {
		const v = Number(this.contextKeyService.getContextKeyValue<number>('apotheosys.working'));
		return Number.isFinite(v) && v > 0 ? v : 0;
	}

	private async confirmStop(verb: string): Promise<boolean> {
		const n = this.runningCount();
		if (!n) {
			return false;
		}
		const who = n === 1 ? '1 conversa do Apotheosys ainda está trabalhando' : `${n} conversas do Apotheosys ainda estão trabalhando`;
		const res = await this.dialogService.confirm({
			type: 'warning',
			message: 'SUA I.A. VAI PARAR DE RODAR. Tem certeza?',
			detail: `${who}. Se você ${verb} agora, a I.A. e os agentes param no meio e o que estava em andamento se perde.`,
			primaryButton: `Sim, parar a I.A. e ${verb}`,
			cancelButton: 'Não, deixar rodando'
		});
		return !res.confirmed;
	}
}

registerWorkbenchContribution2(
	ApotheosysShutdownGuard.ID,
	ApotheosysShutdownGuard,
	WorkbenchPhase.AfterRestored
);

// Cada janela da IDE tem a própria extensão e os próprios agentes, mas a ponte nativa (navegador
// integrado, controle da IDE) é uma só no processo principal. A extensão pergunta o id da janela
// dela e manda em todo pedido, para a ponte nunca agir em outra janela (outro projeto).
CommandsRegistry.registerCommand('apotheosys.ide.windowId', accessor => accessor.get(INativeHostService).windowId);
