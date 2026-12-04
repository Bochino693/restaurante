/* =========================================================================
   IMPRESSÃO DAS NOTINHAS — Cantinho Família
   -------------------------------------------------------------------------
   Um motor só para o Caixa e para a tela de Pedidos (antes eram duas cópias
   diferentes, com layouts e regras diferentes).

   O que ele garante:
   • FILA PERSISTENTE: o pedido entra numa fila guardada no navegador. Se o
     QZ Tray estiver fechado ou a impressora desligada, a notinha NÃO se
     perde: fica na fila e sai sozinha quando a conexão voltar — mesmo que
     a página seja recarregada.
   • RECONEXÃO: se o QZ Tray reiniciar, a próxima impressão reconecta.
   • IMPRESSORA ESCOLHIDA: nome e largura do papel (80 mm = 48 colunas,
     58 mm = 32 colunas) ficam salvos; sem escolha, procura a térmica.
   • LAYOUT: o da versão eb7bb7f (VIA BALCAO / VIA COZINHA em letra
     grande, 32 colunas), com o telefone do cliente na via do balcão.

   O que impede a mesma notinha de sair duas vezes:
   • UMA ABA POR VEZ: a fila é a mesma para todas as abas (Caixa, Pedidos,
     duas janelas do Caixa...). Só a aba que pega a trava do navegador
     imprime; as outras esperam. Antes cada aba imprimia a fila inteira.
   • CADA VIA É ANOTADA: a via que saiu fica marcada na hora. Se a da
     cozinha falhar, a nova tentativa manda só a cozinha (antes saía o
     balcão de novo a cada tentativa).
   • PEDIDO QUE JÁ ESTÁ NA FILA NÃO ENTRA DE NOVO: "Reimprimir" durante uma
     tentativa só manda o que falta, em vez de imprimir tudo outra vez.
   • SEM REPETIÇÃO ÀS CEGAS: se o QZ já recebeu a notinha e deu erro, não
     manda de novo na mesma hora (ela pode ter saído no papel).
   ========================================================================= */
(function () {
    "use strict";

    if (window.Impressora) return;

    const QZ_URL = "https://cdn.jsdelivr.net/npm/qz-tray@2.2.4/qz-tray.js";
    const CHAVE_CONFIG = "cf_impressora_config";
    const CHAVE_FILA_ANTIGA = "cf_fila_impressao";     // formato antigo: uma lista só
    const PREFIXO_JOB = "cf_fila_impressao:";           // agora: uma chave por pedido na fila
    const CHAVE_TRAVA = "cf_fila_trava";                // trava reserva (navegador sem Web Locks)
    const NOME_TRAVA = "cf-impressao-fila";
    const CHAVE_ULTIMO = "pdv_ultimo_pedido_impressao";
    const PREFERIDAS = ["MP-4200", "BEMATECH", "ELGIN", "EPSON", "DARUMA", "POS", "THERMAL", "TERMICA"];
    const TENTATIVAS = 3;
    const INTERVALO_VIAS_MS = 700;
    const REPROCESSAR_MS = 15000;
    const OUTRA_ABA_MS = 3000;                          // outra aba imprimindo: confere de novo
    const TRAVA_VALIDADE_MS = 60000;                    // trava reserva de aba fechada expira
    const ID_ABA = Math.random().toString(36).slice(2) + Date.now().toString(36);
    const TODAS_AS_VIAS = ["balcao", "cozinha"];

    const ESC = {
        INIT: "\x1B\x40",
        CP850: "\x1B\x74\x02",
        CENTRO: "\x1B\x61\x01",
        ESQUERDA: "\x1B\x61\x00",
        NEGRITO: "\x1B\x45\x01",
        NORMAL: "\x1B\x45\x00",
        GRANDE: "\x1D\x21\x11",        // largura e altura dobradas
        ALTO: "\x1D\x21\x01",          // só a altura dobrada (mantém as colunas)
        TAMANHO_NORMAL: "\x1D\x21\x00",
        CORTE: "\x1D\x56\x42\x03",     // avança 3 linhas e corta
        AVANCO: "\n\n\n"
    };

    /* ------------------------------------------------------------ estado */
    let qzCarregando = null;
    let conectando = null;
    let impressoraCache = null;
    let imprimindo = false;
    const ouvintes = new Set();

    function avisar(estado, detalhe) {
        ouvintes.forEach(fn => {
            try { fn(estado, detalhe); } catch (_) { /* ouvinte não derruba a fila */ }
        });
    }

    function lerJSON(chave, padrao) {
        try {
            const bruto = localStorage.getItem(chave);
            return bruto ? JSON.parse(bruto) : padrao;
        } catch (_) {
            return padrao;
        }
    }

    function gravarJSON(chave, valor) {
        try { localStorage.setItem(chave, JSON.stringify(valor)); } catch (_) { /* cheio/privado */ }
    }

    function config() {
        const c = lerJSON(CHAVE_CONFIG, {});
        return {
            impressora: c.impressora || "",
            colunas: Number(c.colunas) === 32 ? 32 : 48,
            vias: c.vias === "balcao" || c.vias === "cozinha" ? c.vias : "ambas"
        };
    }

    function salvarConfig(novo) {
        gravarJSON(CHAVE_CONFIG, { ...config(), ...novo });
        impressoraCache = null;
    }

    /** "ambas" (ou vazio) → ["balcao", "cozinha"]; "balcao" → ["balcao"]... */
    function listaDeVias(escolha) {
        return escolha === "balcao" || escolha === "cozinha" ? [escolha] : TODAS_AS_VIAS.slice();
    }

    const esperar = ms => new Promise(r => setTimeout(r, ms));

    /* --------------------------------------------------------- texto */
    function limpar(txt) {
        return String(txt ?? "")
            .normalize("NFD")
            .replace(/[̀-ͯ]/g, "")
            .replace(/[^\x20-\x7E]/g, "")
            .replace(/\s+/g, " ")
            .trim();
    }

    function moeda(v) {
        return "R$ " + Number(v || 0).toFixed(2).replace(".", ",");
    }

    function quebrar(texto, largura) {
        const palavras = limpar(texto).split(" ").filter(Boolean);
        const linhas = [];
        let linha = "";
        palavras.forEach(p => {
            while (p.length > largura) {          // palavra maior que a linha
                if (linha) { linhas.push(linha); linha = ""; }
                linhas.push(p.slice(0, largura));
                p = p.slice(largura);
            }
            const teste = linha ? linha + " " + p : p;
            if (teste.length > largura && linha) {
                linhas.push(linha);
                linha = p;
            } else {
                linha = teste;
            }
        });
        if (linha) linhas.push(linha);
        return linhas;
    }

    /** "esquerda ........ direita" ocupando a linha inteira. */
    function linhaValor(esq, dir, largura) {
        // O recuo do começo (adicionais "   + 1x ...") é mantido.
        const recuo = (String(esq).match(/^ */) || [""])[0];
        esq = recuo + limpar(esq);
        dir = limpar(dir);
        const espaco = largura - dir.length - 1;
        if (esq.length > espaco) {
            const partes = quebrar(esq, espaco);
            const ultima = partes.pop();
            return partes.map(p => p + "\n").join("") +
                ultima.padEnd(espaco) + " " + dir + "\n";
        }
        return esq.padEnd(espaco) + " " + dir + "\n";
    }

    function centro(txt, largura) {
        return quebrar(txt, largura).map(l => {
            const sobra = Math.max(0, largura - l.length);
            return " ".repeat(Math.floor(sobra / 2)) + l;
        }).join("\n") + "\n";
    }

    const traco = (c, n) => c.repeat(n) + "\n";

    /* ---------------------------------------------------- normalização */
    function normalizarItens(itens) {
        if (!Array.isArray(itens)) return [];
        return itens.map((item, i) => {
            const adicionais = Array.isArray(item?.adicionais)
                ? item.adicionais.map(a => ({
                    nome: String(a?.nome || "").trim(),
                    qtd: Number(a?.qtd ?? a?.quantidade ?? 1),
                    preco: Number(a?.preco ?? 0)
                })).filter(a => a.nome && a.qtd > 0 && Number.isFinite(a.preco))
                : [];
            const qtd = Number(item?.qtd ?? item?.quantidade ?? 0);
            const somaAdd = adicionais.reduce((s, a) => s + a.preco * a.qtd, 0);
            let base = Number(item?.precoBase ?? item?.preco_base ?? NaN);
            const unit = Number(item?.precoUnitario ?? item?.preco_unitario ?? NaN);
            if (!Number.isFinite(base)) {
                base = Number.isFinite(unit) ? Math.max(0, unit - somaAdd) : Number(item?.preco ?? 0);
            }
            const unitario = Number.isFinite(unit) && unit > 0 ? unit : base + somaAdd;
            const subtotal = Number(item?.subtotal ?? 0) > 0 ? Number(item.subtotal) : unitario * qtd;
            return {
                id: item?.id ?? i,
                nome: String(item?.nome || item?.nome_produto || "").trim(),
                qtd,
                precoBase: base,
                precoUnitario: unitario,
                subtotal,
                adicionais
            };
        }).filter(i => i.nome && Number.isFinite(i.qtd) && i.qtd > 0);
    }

    function normalizarPedido(p = {}) {
        const end = p.endereco || {};
        const itens = normalizarItens(p.itens);
        const somaItens = itens.reduce((s, i) => s + i.subtotal, 0);
        const totalPedido = Number(p.totalPedido ?? p.total ?? somaItens);
        const taxa = Number(p.taxaMotoca ?? p.taxa_motoca ?? 0);
        const entrega = p.entrega === true || p.entrega === 1 || p.entrega === "true";
        return {
            id: p.id,
            criadoEm: p.criadoEm || p.criado_em || new Date().toLocaleString("pt-BR"),
            nomeCliente: p.nomeCliente || p.nome_cliente || "SEM NOME",
            metodo: String(p.metodo || p.forma_pagamento || ""),
            entrega,
            descricao: p.descricao || "",
            telefone: String(p.telefone || end.telefone || "").trim(),
            endereco: {
                rua: end.rua || p.rua || "",
                numero: end.numero || p.numero || "",
                cep: end.cep || p.cep || ""
            },
            itens,
            somaItens,
            desconto: Math.max(0, Number(p.desconto || 0) || somaItens - totalPedido),
            totalPedido,
            taxaMotoca: entrega ? taxa : 0,
            totalFinal: totalPedido + (entrega ? taxa : 0)
        };
    }

    function validar(pedido) {
        const p = normalizarPedido(pedido);
        if (!p.id) throw new Error("Pedido sem número para impressão.");
        if (!p.itens.length) throw new Error("A impressão foi bloqueada: o pedido chegou sem itens.");
        return p;
    }

    const NOMES_PAGAMENTO = { PIX: "PIX", DINHEIRO: "DINHEIRO", CARTAO: "CARTAO", MISTO: "MISTO" };
    const pagamento = m => NOMES_PAGAMENTO[limpar(m).toUpperCase()] || limpar(m).toUpperCase() || "-";

    /* ------------------------------------------------------ as notinhas */
    /* LAYOUT DA VERSÃO eb7bb7f (o que a equipe já conhece), linha a linha:
       cabeçalho grande "VIA BALCAO / PEDIDO #", 32 colunas, itens iguais
       agrupados. Única diferença: o telefone do cliente na via do balcão. */
    const LINHA = "--------------------------------\n";
    const CORTE_PARCIAL = "\x1D\x56\x01";
    const CORTE_TOTAL = "\x1D\x56\x00";
    const valor = v => Number(v || 0).toFixed(2).replace(".", ",");
    const somaAdicionais = ads => (ads || []).reduce((s, a) => s + Number(a.preco || 0) * Number(a.qtd || 1), 0);

    /** Itens iguais (mesmo nome e mesmos adicionais) numa linha só. */
    function agrupar(itens) {
        const mapa = {};
        itens.forEach(item => {
            const chave = item.nome + "_" + item.adicionais
                .map(a => `${a.nome}:${a.preco}:${a.qtd || 1}`).sort().join("|");
            if (!mapa[chave]) {
                mapa[chave] = { nome: item.nome, qtd: item.qtd, precoBase: item.precoBase,
                    subtotal: item.subtotal, adicionais: item.adicionais };
            } else {
                mapa[chave].qtd += item.qtd;
                mapa[chave].subtotal += item.subtotal;
            }
        });
        return Object.values(mapa);
    }

    function subtotalDe(item) {
        if (Number(item.subtotal) > 0) return Number(item.subtotal);
        return (Number(item.precoBase || 0) + somaAdicionais(item.adicionais)) * Number(item.qtd || 0);
    }

    function gerarBalcao(pedido) {
        const p = validar(pedido);
        const itens = agrupar(p.itens);
        let t = "";
        t += ESC.INIT + ESC.CP850 + ESC.CENTRO + ESC.NEGRITO + ESC.GRANDE;
        t += "VIA BALCAO\n";
        t += `PEDIDO #${p.id}\n`;
        t += ESC.TAMANHO_NORMAL + ESC.NORMAL;
        t += LINHA;
        t += ESC.ESQUERDA;
        t += `Data: ${limpar(p.criadoEm)}\n`;
        t += `Cliente: ${limpar(p.nomeCliente)}\n`;
        if (p.telefone) t += `Tel: ${limpar(p.telefone)}\n`;
        if (p.descricao) t += `Obs: ${limpar(p.descricao)}\n`;
        t += `Pagamento: ${limpar(p.metodo).toUpperCase()}\n`;
        t += p.entrega ? "Tipo: ENTREGA\n" : "Tipo: RETIRADA BALCAO\n";
        if (p.entrega && p.endereco) {
            t += `End: ${limpar(p.endereco.rua)}, ${limpar(p.endereco.numero)}\n`;
            if (p.endereco.cep) t += `CEP: ${limpar(p.endereco.cep)}\n`;
        }
        t += LINHA;
        t += ESC.NEGRITO + "ITENS DO PEDIDO\n" + ESC.NORMAL;
        t += LINHA;

        let subtotalGeral = 0;
        itens.forEach(item => {
            const qtd = Number(item.qtd || 1);
            const sub = subtotalDe(item);
            subtotalGeral += sub;
            quebrar(`${qtd}x ${item.nome}`, 22).forEach((linha, i) => {
                t += i === 0 ? linha.padEnd(22).slice(0, 22) + ` R$ ${valor(sub)}\n` : `${linha}\n`;
            });
            t += `   Unit: R$ ${valor(qtd > 0 ? sub / qtd : 0)}\n`;
            item.adicionais.forEach(a => {
                const q = Number(a.qtd || 1);
                t += `   + ${q}x ${limpar(a.nome)} R$ ${valor(Number(a.preco || 0) * q)}\n`;
            });
            t += "\n";
        });

        const totalPedido = Number.isFinite(p.totalPedido) ? Math.max(0, p.totalPedido) : subtotalGeral;
        const desconto = Math.max(0, Number(p.desconto || 0) || (subtotalGeral - totalPedido));
        const taxa = p.entrega ? Number(p.taxaMotoca || 0) : 0;

        t += LINHA;
        t += `Subtotal:     R$ ${valor(subtotalGeral)}\n`;
        if (desconto > 0.009) t += `Desconto:     R$ ${valor(desconto)}\n`;
        if (taxa > 0) t += `Taxa Entrega: R$ ${valor(taxa)}\n`;
        t += ESC.NEGRITO + `TOTAL FINAL:  R$ ${valor(totalPedido + taxa)}\n` + ESC.NORMAL;
        t += LINHA;
        t += ESC.NEGRITO + `PAGAMENTO:    ${limpar(p.metodo).toUpperCase()}\n` + ESC.NORMAL;
        t += "\n\n\n\n\n\n";
        t += CORTE_PARCIAL;
        return t;
    }

    function gerarCozinha(pedido) {
        const p = validar(pedido);
        const itens = agrupar(p.itens);
        let t = "";
        t += ESC.INIT + ESC.CP850 + ESC.CENTRO + ESC.NEGRITO + ESC.GRANDE;
        t += "VIA COZINHA\n";
        t += `PEDIDO #${p.id}\n`;
        t += ESC.TAMANHO_NORMAL + ESC.NORMAL;
        t += LINHA;
        t += ESC.ESQUERDA;
        t += `Cliente: ${limpar(p.nomeCliente).toUpperCase()}\n`;
        t += p.entrega ? "ENTREGA\n" : "RETIRADA BALCAO\n";
        t += `PAGAMENTO: ${limpar(p.metodo).toUpperCase()}\n`;
        if (p.descricao) t += `OBS: ${limpar(p.descricao).toUpperCase()}\n`;
        t += LINHA;
        t += ESC.NEGRITO + "PREPARO\n" + ESC.NORMAL;
        t += LINHA;

        let totalProdutos = 0;
        itens.forEach(item => {
            const qtd = Number(item.qtd || 1);
            const unitCompleto = Number(item.precoBase || 0) + somaAdicionais(item.adicionais);
            const sub = subtotalDe(item);
            totalProdutos += sub;
            t += ESC.NEGRITO;
            t += `${qtd}x ${limpar(item.nome).toUpperCase()}  R$ ${valor(sub)}\n`;
            t += ESC.NORMAL;
            t += `   UNIT: R$ ${valor(qtd > 0 ? sub / qtd : unitCompleto)}\n`;
            item.adicionais.forEach(a => {
                const q = Number(a.qtd || 1);
                const total = Number(a.preco || 0) * q;
                t += `   + ${q}x ${limpar(a.nome).toUpperCase()}`;
                if (total > 0) t += ` R$ ${valor(total)}`;
                t += "\n";
            });
            t += "\n";
        });

        const totalPedido = Number(p.totalPedido || 0);
        const taxa = p.entrega ? Number(p.taxaMotoca || 0) : 0;
        const desconto = Math.max(0, Number(p.desconto || 0) || (totalProdutos - totalPedido));

        t += LINHA;
        t += ESC.NEGRITO + `TOTAL PRODUTOS: R$ ${valor(totalProdutos)}\n` + ESC.NORMAL;
        if (desconto > 0.009) {
            t += `DESCONTO:       R$ ${valor(desconto)}\n`;
            t += `APOS DESCONTO:  R$ ${valor(totalPedido)}\n`;
        }
        if (taxa > 0) t += `TAXA ENTREGA:   R$ ${valor(taxa)}\n`;
        t += ESC.NEGRITO + `TOTAL FINAL:    R$ ${valor(totalPedido + taxa)}\n` + ESC.NORMAL;
        t += LINHA;
        t += ESC.CENTRO;
        t += ESC.NEGRITO + "BOM TRABALHO!\n" + ESC.NORMAL;
        t += "\n\n\n\n\n\n";
        t += CORTE_TOTAL;
        return t;
    }

    /* ------------------------------------------------------- QZ Tray */
    /* SEGURANÇA (certificado próprio + assinatura feita no servidor): é o que
       permite ao QZ LEMBRAR a permissão do site. Mas ela NUNCA pode impedir a
       impressão: se o servidor não tem certificado, ou se uma assinatura
       falhar, a chamada segue sem assinatura (o QZ pergunta "Permitir?") e a
       notinha sai. Antes, uma assinatura recusada cancelava até a lista de
       impressoras ("Failed to sign request") e nada mais funcionava. */
    let seguranca = null;          // promessa de { modo, detalhe }
    let falhaAssinatura = "";      // última falha de assinatura (diagnóstico)
    let avisoImpressora = "";      // impressora salva que sumiu (diagnóstico)

    function configurarSeguranca() {
        if (seguranca) return seguranca;
        seguranca = fetch("/api/qz/certificado/", { credentials: "same-origin", cache: "no-store" })
            .then(r => r.ok ? r.text() : Promise.reject(new Error(`o servidor respondeu ${r.status}`)))
            .then(pem => {
                if (!/BEGIN CERTIFICATE/.test(pem)) throw new Error("a resposta não é um certificado");
                try { qz.security.setSignatureAlgorithm("SHA512"); } catch (_) { /* QZ antigo */ }
                qz.security.setCertificatePromise(resolve => resolve(pem));
                qz.security.setSignaturePromise(paraAssinar => resolve => {
                    fetch("/api/qz/assinar/", {
                        method: "POST",
                        credentials: "same-origin",
                        headers: { "X-CSRFToken": cookie("csrftoken"), "Content-Type": "text/plain" },
                        body: paraAssinar
                    })
                        .then(r => r.ok ? r.text() : Promise.reject(new Error(`assinatura recusada (${r.status})`)))
                        .then(assinatura => { falhaAssinatura = ""; resolve(assinatura); })
                        .catch(erro => {
                            falhaAssinatura = erro.message;
                            console.warn("QZ: seguindo sem assinatura:", erro.message);
                            resolve("");   // sem assinatura o QZ pergunta, mas imprime
                        });
                });
                return { modo: "assinado" };
            })
            .catch(erro => {
                console.warn("QZ: sem certificado do site, o QZ vai pedir permissão:", erro.message);
                return { modo: "sem-certificado", detalhe: erro.message };
            });
        return seguranca;
    }

    function carregarQZ() {
        if (window.qz) return configurarSeguranca().then(() => undefined);
        if (qzCarregando) return qzCarregando;
        qzCarregando = new Promise((resolve, reject) => {
            const s = document.createElement("script");
            s.src = QZ_URL;
            s.onload = () => {
                if (!window.qz) return reject(new Error("QZ Tray não disponível."));
                configurarSeguranca().then(() => resolve());
            };
            s.onerror = () => {
                qzCarregando = null;
                reject(new Error("Não foi possível baixar o componente do QZ Tray (sem internet?)."));
            };
            document.head.appendChild(s);
        });
        return qzCarregando;
    }

    /* Desde o Chrome 147 (abril de 2026), um site só fala com o QZ Tray
       (localhost) com a permissão "Acesso à rede local" / "Apps neste
       dispositivo". Ignorar o aviso 3 vezes conta como "Bloquear". */
    async function estadoRedeLocal() {
        if (!navigator.permissions || !navigator.permissions.query) return "sem-suporte";
        for (const nome of ["loopback-network", "local-network-access"]) {
            try { return (await navigator.permissions.query({ name: nome })).state; } catch (_) { /* nome não existe neste navegador */ }
        }
        return "sem-suporte";
    }

    const COMO_LIBERAR_CHROME =
        "No Chrome, clique no ícone à esquerda do endereço do site → Configurações do site → " +
        "\"Acesso à rede local\" (ou \"Apps neste dispositivo\") → Permitir. Depois recarregue a página.";
    const COMO_DESBLOQUEAR_QZ =
        "No ícone do QZ Tray (perto do relógio): Advanced → Site Manager → aba Blocked → " +
        "selecione o site → Remove. Depois recarregue a página e clique em Allow.";

    function erroCom(codigo, mensagem) {
        const e = new Error(mensagem);
        e.codigo = codigo;
        return e;
    }

    /* Transforma o erro do QZ/Chrome numa instrução do que fazer. */
    async function explicar(erro, conectando) {
        const texto = String((erro && erro.message) || erro || "");
        if (/block/i.test(texto)) {
            return erroCom("qz-bloqueado", "O QZ Tray bloqueou este site. " + COMO_DESBLOQUEAR_QZ);
        }
        if (/printer.*(not|could not).*found|cannot find printer|no printer/i.test(texto)) {
            return erroCom("impressora-sumiu",
                "A impressora escolhida não existe mais neste computador. Abra a engrenagem da impressora e escolha a certa.");
        }
        if (!conectando) return erro instanceof Error ? erro : new Error(texto || "Falha ao imprimir.");
        const permissao = await estadoRedeLocal();
        if (permissao === "denied") {
            return erroCom("chrome-bloqueou", "O Chrome bloqueou o acesso ao QZ Tray. " + COMO_LIBERAR_CHROME);
        }
        if (permissao === "prompt") {
            return erroCom("chrome-perguntando",
                "O Chrome está pedindo permissão para o site acessar este computador: clique em Permitir no aviso " +
                "perto da barra de endereço (se ele sumiu, recarregue a página).");
        }
        return erroCom("qz-fechado",
            "O QZ Tray não respondeu. Abra o QZ Tray no computador do caixa (ícone perto do relógio) e tente de novo. " +
            "Se ele já estiver aberto, confira a permissão de rede local do Chrome: " + COMO_LIBERAR_CHROME);
    }

    async function conectar() {
        await carregarQZ();
        if (qz.websocket.isActive()) return;
        if (conectando) return conectando;
        conectando = (async () => {
            try {
                // Se o certificado não veio antes (rede, deploy), tenta de novo.
                if ((await seguranca).modo !== "assinado") { seguranca = null; await configurarSeguranca(); }
                qz.websocket.setClosedCallbacks(() => {
                    impressoraCache = null;
                    avisar("desconectado");
                });
                await qz.websocket.connect({ retries: 3, delay: 1 });
            } catch (erro) {
                throw await explicar(erro, true);
            } finally {
                conectando = null;
            }
        })();
        return conectando;
    }

    async function listarImpressoras() {
        await conectar();
        let lista = await qz.printers.find();
        if (!Array.isArray(lista)) lista = lista ? [lista] : [];
        return lista.map(String);
    }

    async function escolherImpressora(forcar) {
        if (impressoraCache && !forcar) return impressoraCache;
        const lista = await listarImpressoras();
        if (!lista.length) {
            throw new Error("Nenhuma impressora encontrada. Confira se ela está ligada e conectada.");
        }
        const desejada = config().impressora;
        let achada = desejada && lista.find(n => n.toUpperCase() === desejada.toUpperCase());
        avisoImpressora = "";
        if (desejada && !achada) {
            // Ex.: depois de trocar a placa-mãe o Windows recria a impressora
            // como "MP-4200 TH (Cópia 1)" e a antiga fica offline.
            avisoImpressora = `A impressora salva "${desejada}" não existe mais neste computador.`;
        }
        if (!achada) {
            for (const termo of PREFERIDAS) {
                achada = lista.find(n => n.toUpperCase().includes(termo));
                if (achada) break;
            }
        }
        if (!achada) {
            try {
                const padrao = await qz.printers.getDefault();
                achada = lista.find(n => n === String(padrao));
            } catch (_) { /* segue para a primeira */ }
        }
        impressoraCache = achada || lista[0];
        if (avisoImpressora) avisoImpressora += ` Usando "${impressoraCache}". Escolha a certa na engrenagem.`;
        return impressoraCache;
    }

    /* Erros que garantem que a notinha NÃO foi aceita pelo QZ (sem conexão,
       impressora inexistente, site bloqueado): tentar de novo na hora não
       corre o risco de imprimir duas vezes. */
    function naoChegouAoQZ(erro) {
        const texto = String((erro && erro.message) || erro || "");
        return /not (yet )?(been )?established|not connected|unable to establish|no connection|printer.*(not|could not).*found|cannot find printer|no printer|block|denied|reject/i.test(texto);
    }

    async function imprimirTexto(texto) {
        let ultimoErro = null;
        for (let tentativa = 1; tentativa <= TENTATIVAS; tentativa++) {
            let entregue = false;
            try {
                await conectar();
                const nome = await escolherImpressora(tentativa > 1);
                const cfg = qz.configs.create(nome, { encoding: "CP850", copies: 1, jobName: "Cantinho Familia" });
                entregue = true;
                await qz.print(cfg, [{ type: "raw", format: "plain", data: texto }]);
                return nome;
            } catch (erro) {
                ultimoErro = erro;
                impressoraCache = null;
                // O QZ já recebeu a notinha e o erro não diz que ela foi
                // recusada (ex.: a conexão caiu no meio): ela pode ter saído
                // no papel. Repetir aqui imprimiria a mesma via de novo; a
                // fila tenta outra vez mais tarde.
                if (entregue && !naoChegouAoQZ(erro)) break;
                if (tentativa < TENTATIVAS) {
                    try {
                        if (window.qz && qz.websocket.isActive()) await qz.websocket.disconnect();
                    } catch (_) { /* já caiu */ }
                    await esperar(800 * tentativa);
                }
            }
        }
        throw await explicar(ultimoErro || new Error("Falha ao imprimir."), false);
    }

    function imprimirVia(pedido, via) {
        return imprimirTexto(via === "balcao" ? gerarBalcao(pedido) : gerarCozinha(pedido));
    }

    /** Imprime direto, sem fila e sem trava. As telas usam imprimir(). */
    async function imprimirAgora(pedido, vias) {
        const p = validar(pedido);
        const lista = listaDeVias(vias || config().vias);
        for (let i = 0; i < lista.length; i++) {
            if (i > 0) await esperar(INTERVALO_VIAS_MS);
            await imprimirVia(p, lista[i]);
        }
    }

    /* ---------------------------------------------- confirmação no servidor */
    function cookie(nome) {
        const achado = document.cookie.split(";").map(c => c.trim()).find(c => c.startsWith(nome + "="));
        return achado ? decodeURIComponent(achado.slice(nome.length + 1)) : "";
    }

    async function confirmarNoServidor(id) {
        try {
            const r = await fetch(`/api/confirmar-impressao/${encodeURIComponent(id)}/`, {
                method: "POST",
                credentials: "same-origin",
                headers: { "X-CSRFToken": cookie("csrftoken"), "X-Requested-With": "XMLHttpRequest" }
            });
            return r.ok;
        } catch (_) {
            return false;
        }
    }

    /* ---------------------------------------------------------- a fila
       Cada pedido na fila é uma chave própria no localStorage
       ("cf_fila_impressao:<chave>"). Assim, uma aba pondo um pedido na fila
       nunca apaga, sem querer, o que outra aba acabou de gravar (com uma
       lista só, as duas liam, mexiam e gravavam a lista inteira).

       Um pedido na fila: { chave, criado, pedido, viasLista: ["balcao",
       "cozinha"], feitas: ["balcao"], confirmar, tentativas }. */
    function fila() {
        const jobs = [];
        try {
            for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i);
                if (!k || !k.startsWith(PREFIXO_JOB)) continue;
                const job = lerJSON(k, null);
                if (job && job.chave && job.pedido) jobs.push(job);
            }
        } catch (_) { /* armazenamento bloqueado */ }
        return jobs.sort((a, b) => (a.criado || 0) - (b.criado || 0) || String(a.chave).localeCompare(String(b.chave)));
    }

    const lerJob = chave => lerJSON(PREFIXO_JOB + chave, null);
    const gravarJob = job => gravarJSON(PREFIXO_JOB + job.chave, job);

    function removerJob(chave) {
        try { localStorage.removeItem(PREFIXO_JOB + chave); } catch (_) { /* bloqueado */ }
    }

    function viasDoJob(job) {
        // Pedidos gravados pela versão anterior não têm viasLista.
        return Array.isArray(job.viasLista) && job.viasLista.length
            ? job.viasLista
            : listaDeVias(job.vias || config().vias);
    }

    function marcarViaFeita(chave, via) {
        const job = lerJob(chave);
        if (!job) return;
        job.feitas = [...new Set([...(job.feitas || []), via])];
        gravarJob(job);
    }

    // A fila antiga (uma lista só) passa para o formato novo, sem perder nada.
    function migrarFilaAntiga() {
        const antiga = lerJSON(CHAVE_FILA_ANTIGA, null);
        if (!Array.isArray(antiga)) return;
        antiga.forEach((job, i) => {
            if (!job || !job.pedido) return;
            const chave = job.chave || `${job.pedido.id}-${Date.now()}-${i}`;
            if (lerJob(chave)) return;
            gravarJob({ ...job, chave, criado: job.criado || Date.now() + i, feitas: job.feitas || [] });
        });
        try { localStorage.removeItem(CHAVE_FILA_ANTIGA); } catch (_) { /* bloqueado */ }
    }

    /* ------------------------------------------- trava entre as abas
       Só uma aba do navegador imprime a fila de cada vez. Com o Web Locks
       (Chrome, Edge, Firefox), a trava some sozinha quando a aba fecha. */
    async function comTrava(fn) {
        let travas = null;
        try { travas = navigator.locks && typeof navigator.locks.request === "function" ? navigator.locks : null; } catch (_) { /* ok */ }
        if (!travas) return comTravaReserva(fn);
        let rodou = false;
        try {
            return await travas.request(NOME_TRAVA, { ifAvailable: true }, trava => {
                if (!trava) return false;          // outra aba está imprimindo
                rodou = true;
                return fn();
            });
        } catch (erro) {
            if (rodou) throw erro;
            return comTravaReserva(fn);            // Web Locks indisponível nesta página
        }
    }

    /* Reserva para navegador sem Web Locks: trava com prazo no localStorage,
       renovada enquanto imprime (se a aba fechar, vence sozinha). */
    async function comTravaReserva(fn) {
        const atual = lerJSON(CHAVE_TRAVA, null);
        if (atual && atual.dono !== ID_ABA && atual.ate > Date.now()) return false;
        const renovar = () => gravarJSON(CHAVE_TRAVA, { dono: ID_ABA, ate: Date.now() + TRAVA_VALIDADE_MS });
        renovar();
        const timer = setInterval(renovar, TRAVA_VALIDADE_MS / 6);
        try {
            return await fn();
        } finally {
            clearInterval(timer);
            soltarTravaReserva();
        }
    }

    function soltarTravaReserva() {
        const atual = lerJSON(CHAVE_TRAVA, null);
        if (atual && atual.dono === ID_ABA) {
            try { localStorage.removeItem(CHAVE_TRAVA); } catch (_) { /* ok */ }
        }
    }

    /* ---------------------------------- avisos para quem pediu a notinha
       Quem pediu pode estar em outra aba (a que imprimiu foi outra): o
       resultado também vai pelo BroadcastChannel. O erro é avisado uma vez
       só; o "ok" chega quando a notinha finalmente sai. */
    const callbacks = new Map();   // chave → [{ onOk, onErro, avisouErro }]
    let canal = null;
    try { canal = new BroadcastChannel("cf-impressao"); } catch (_) { /* navegador antigo */ }

    function guardarCallbacks(chave, opcoes) {
        if (!opcoes.onOk && !opcoes.onErro) return;
        if (!callbacks.has(chave)) callbacks.set(chave, []);
        callbacks.get(chave).push({ onOk: opcoes.onOk, onErro: opcoes.onErro, avisouErro: false });
    }

    function entregarResultado(chave, erro) {
        const lista = callbacks.get(chave);
        if (!lista) return;
        if (!erro) callbacks.delete(chave);
        lista.forEach(cb => {
            try {
                if (!erro) cb.onOk && cb.onOk();
                else if (!cb.avisouErro) { cb.avisouErro = true; cb.onErro && cb.onErro(erro); }
            } catch (_) { /* um aviso com problema não derruba a fila */ }
        });
    }

    function resultado(chave, erro) {
        entregarResultado(chave, erro);
        try { canal && canal.postMessage({ tipo: "resultado", chave, erro: erro ? erro.message : "" }); } catch (_) { /* ok */ }
    }

    function avisarFila(estado, detalhe, restantes) {
        avisar(estado, detalhe, restantes);
        try { canal && canal.postMessage({ tipo: "estado", estado, detalhe, restantes }); } catch (_) { /* ok */ }
    }

    if (canal) {
        canal.onmessage = e => {
            const m = e.data || {};
            if (m.tipo === "resultado" && m.chave) entregarResultado(m.chave, m.erro ? new Error(m.erro) : null);
            if (m.tipo === "estado") avisar(m.estado, m.detalhe, m.restantes);
        };
    }

    /**
     * Põe na fila e imprime. `opcoes`: { vias ("ambas" | "balcao" |
     * "cozinha"; padrão: a da configuração), confirmar (padrão true),
     * onOk(), onErro(erro) }. O pedido fica guardado até sair na impressora.
     *
     * Se este pedido já está na fila (esperando a impressora ou saindo agora),
     * ele NÃO entra de novo: quem pediu passa a acompanhar o que já está lá,
     * e só as vias que faltam são impressas.
     */
    function imprimir(pedido, opcoes = {}) {
        let p;
        try {
            p = validar(JSON.parse(JSON.stringify(pedido)));
        } catch (erro) {
            avisar("erro", erro.message);
            opcoes.onErro && opcoes.onErro(erro);
            return false;
        }
        try { sessionStorage.setItem(CHAVE_ULTIMO, JSON.stringify(p)); } catch (_) { /* ok */ }

        const pedidas = listaDeVias(opcoes.vias || config().vias);
        const naFila = fila().filter(j => String(j.pedido.id) === String(p.id));
        const jaNaFila = new Set(naFila.flatMap(viasDoJob));
        const faltam = pedidas.filter(v => !jaNaFila.has(v));

        if (!faltam.length) {
            const existente = naFila.filter(j => viasDoJob(j).some(v => pedidas.includes(v))).pop();
            guardarCallbacks(existente.chave, opcoes);
            processar();
            return true;
        }

        const job = {
            chave: `${p.id}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            criado: Date.now(),
            pedido: p,
            viasLista: faltam,
            feitas: [],
            confirmar: opcoes.confirmar !== false,
            tentativas: 0
        };
        gravarJob(job);
        guardarCallbacks(job.chave, opcoes);
        processar();
        return true;
    }

    /* Imprime as vias que ainda não saíram, marcando cada uma assim que sai. */
    async function imprimirJob(chave) {
        let imprimiuAlguma = false;
        const inicial = lerJob(chave);
        if (!inicial) return;
        for (const via of viasDoJob(inicial)) {
            const atual = lerJob(chave);
            if (!atual) return;
            if ((atual.feitas || []).includes(via)) continue;   // já saiu numa tentativa anterior
            if (imprimiuAlguma) await esperar(INTERVALO_VIAS_MS);
            await imprimirVia(atual.pedido, via);
            marcarViaFeita(chave, via);
            imprimiuAlguma = true;
        }
    }

    async function rodarFila() {
        avisarFila("imprimindo", fila().length);
        const vistos = new Set();
        let erroFinal = null;
        for (let job = fila()[0]; job && !vistos.has(job.chave); job = fila().find(j => !vistos.has(j.chave))) {
            vistos.add(job.chave);
            try {
                await imprimirJob(job.chave);
                removerJob(job.chave);
                if (job.confirmar) confirmarNoServidor(job.pedido.id);
                resultado(job.chave, null);
            } catch (erro) {
                erroFinal = erro;
                const atual = lerJob(job.chave);
                if (atual) {
                    atual.tentativas = (atual.tentativas || 0) + 1;
                    gravarJob(atual);
                }
                resultado(job.chave, erro);
                break;   // a impressora não está respondendo: tenta a fila de novo depois
            }
        }
        const restantes = fila().length;
        if (erroFinal) avisarFila("erro", erroFinal.message, restantes);
        else avisarFila(restantes ? "imprimindo" : "ok", restantes);
        return true;
    }

    let conferirDepois = null;

    function processar() {
        if (imprimindo || !fila().length) return Promise.resolve();
        imprimindo = true;
        return comTrava(rodarFila)
            .then(rodou => {
                if (rodou !== false) return;
                // Outra aba está imprimindo: ela também pega os pedidos desta.
                // Confere de novo daqui a pouco, caso ela já estivesse no fim.
                avisar("imprimindo", fila().length);
                clearTimeout(conferirDepois);
                conferirDepois = setTimeout(() => { if (fila().length) processar(); }, OUTRA_ABA_MS);
            })
            .catch(erro => console.warn("Fila de impressão:", erro && erro.message ? erro.message : erro))
            .finally(() => { imprimindo = false; });
    }

    migrarFilaAntiga();

    // Quem ficou na fila (QZ fechado, sem papel...) tenta de novo sozinho.
    setInterval(() => { if (fila().length) processar(); }, REPROCESSAR_MS);
    window.addEventListener("online", () => processar());
    window.addEventListener("pagehide", soltarTravaReserva);
    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible" && fila().length) processar();
    });

    function ultimoPedido() {
        try {
            const bruto = sessionStorage.getItem(CHAVE_ULTIMO);
            return bruto ? validar(JSON.parse(bruto)) : null;
        } catch (_) {
            return null;
        }
    }

    async function testar() {
        const L = config().colunas;
        let t = ESC.INIT + ESC.CP850 + ESC.CENTRO + ESC.NEGRITO + ESC.GRANDE + "CANTINHO FAMILIA\n";
        t += ESC.TAMANHO_NORMAL + ESC.NORMAL + "Teste de impressao\n" + traco("=", L) + ESC.ESQUERDA;
        t += linhaValor("Largura", `${L} colunas`, L);
        t += linhaValor("Data", new Date().toLocaleString("pt-BR"), L);
        t += "1234567890".repeat(Math.ceil(L / 10)).slice(0, L) + "\n";
        t += traco("-", L) + ESC.CENTRO + "Se a linha acima coube inteira,\na largura esta certa.\n";
        t += ESC.ESQUERDA + ESC.AVANCO + ESC.CORTE;
        return imprimirTexto(t);
    }

    /* ------------------------------------------------- diagnóstico
       Confere, na ordem, tudo o que precisa estar certo para a notinha sair
       e diz o que fazer em cada item que falhar. */
    const STATUS_IMPRESSORA = {
        OK: "pronta", OFFLINE: "OFFLINE (desligada ou desconectada)", NOT_AVAILABLE: "indisponível",
        PAPER_OUT: "sem papel", PAPER_JAM: "papel enroscado", PAUSED: "pausada no Windows",
        ERROR: "com erro", DOOR_OPEN: "tampa aberta", BUSY: "ocupada", PRINTING: "imprimindo",
        PENDING_DELETION: "sendo removida", USER_INTERVENTION: "precisa de atenção", TONER_LOW: "pouca tinta"
    };

    async function detalhesImpressoras() {
        await conectar();
        try {
            const d = await qz.printers.details();
            if (Array.isArray(d) && d.length) {
                return d.map(x => ({ nome: String(x.name), driver: x.driver || "", porta: x.connection || "", padrao: !!x.default }));
            }
        } catch (_) { /* QZ antigo: só os nomes */ }
        return (await listarImpressoras()).map(nome => ({ nome, driver: "", porta: "", padrao: false }));
    }

    async function statusImpressoras(nomes) {
        const status = {};
        if (!nomes.length || !qz.printers.startListening) return status;
        try {
            qz.printers.setPrinterCallbacks(evento => {
                [].concat(evento || []).forEach(e => {
                    if (!e || !e.printerName || (e.eventType && e.eventType !== "PRINTER")) return;
                    const codigo = String(e.statusText || e.statusCode || "").toUpperCase();
                    // guarda o pior estado de cada impressora
                    if (!status[e.printerName] || codigo !== "OK") {
                        status[e.printerName] = STATUS_IMPRESSORA[codigo] || codigo.toLowerCase();
                    }
                });
            });
            await qz.printers.startListening(nomes);
            await qz.printers.getStatus();
            await esperar(1500);
        } catch (_) {
            /* sem status neste QZ/sistema: segue só com a lista */
        } finally {
            try { await qz.printers.stopListening(); } catch (_) { /* ok */ }
            try { qz.printers.setPrinterCallbacks(() => {}); } catch (_) { /* ok */ }
        }
        return status;
    }

    async function diagnosticar() {
        const passos = [];
        const passo = (ok, titulo, detalhe, dica) => passos.push({ ok, titulo, detalhe: detalhe || "", dica: dica || "" });
        const data = iso => iso ? iso.split("-").reverse().join("/") : "";

        const rede = await estadoRedeLocal();
        let conectado = false;
        let erroConexao = null;
        try {
            await conectar();
            conectado = true;
        } catch (erro) {
            erroConexao = erro;
        }

        // 1. Chrome
        if (rede === "denied") passo(false, "Chrome: acesso à rede local", "Bloqueado para este site.", COMO_LIBERAR_CHROME);
        else if (rede === "granted") passo(true, "Chrome: acesso à rede local", "Permitido para este site.");
        else if (conectado) passo(true, "Chrome: acesso à rede local", "Liberado: o site conversa com o QZ Tray.");
        else if (rede === "prompt") passo(null, "Chrome: acesso à rede local", "Ainda não foi respondido.", "Quando o Chrome perguntar se o site pode acessar este computador, clique em Permitir.");
        else passo(true, "Chrome: acesso à rede local", "Este navegador não pede essa permissão.");

        // 2. Servidor
        try {
            const r = await fetch("/api/qz/diagnostico/", { credentials: "same-origin", cache: "no-store" });
            if (!r.ok) throw new Error(`o servidor respondeu ${r.status}`);
            const srv = await r.json();
            const certo = srv.certificado === "ok" && srv.chave === "ok" && srv.par_confere === true && !srv.vencido;
            passo(certo, "Servidor: certificado e chave do QZ",
                certo ? `Certificado "${srv.titular}", válido até ${data(srv.valido_ate)}. A chave confere com ele.`
                      : "Com problema: o QZ não vai lembrar a permissão.",
                certo ? `Impressão digital SHA-1: ${srv.sha1}` : (srv.problemas || []).join(" "));
        } catch (erro) {
            passo(false, "Servidor: certificado e chave do QZ", "Não consegui consultar (" + erro.message + ").",
                "Confira se está logado e recarregue a página.");
        }

        // 3. QZ Tray
        if (conectado) {
            let versao = "";
            try { versao = await qz.api.getVersion(); } catch (_) { /* ok */ }
            passo(true, "QZ Tray", `Conectado${versao ? " (versão " + versao + ")" : ""}.`);
        } else {
            passo(false, "QZ Tray", "Não conectou.", erroConexao.message);
        }

        // 4. Permissão lembrada
        const seg = seguranca ? await seguranca : null;
        if (seg && seg.modo === "assinado") {
            passo(!falhaAssinatura, "Permissão lembrada (certificado do site)",
                falhaAssinatura ? "A última assinatura falhou: " + falhaAssinatura + ". O QZ vai perguntar, mas imprime."
                                : "O site se identifica para o QZ. Marcando \"Remember this decision\" + Allow, ele não pergunta mais.",
                falhaAssinatura ? "Recarregue a página (o login pode ter expirado). Se continuar, veja o item do servidor."
                                : "Se o QZ continuar perguntando toda hora, o certificado instalado nele (override.crt) não é o deste site: baixe o certificado abaixo, instale e reinicie o QZ.");
        } else {
            passo(null, "Permissão lembrada (certificado do site)",
                "O site está sem certificado: o QZ pergunta \"Permitir?\" a cada conexão (mas imprime).",
                seg && seg.detalhe ? "Detalhe: " + seg.detalhe + "." : "");
        }

        // 5. Impressoras
        if (conectado) {
            try {
                const lista = await detalhesImpressoras();
                if (!lista.length) {
                    passo(false, "Impressoras", "Nenhuma impressora no Windows.",
                        "Instale o driver da Bematech MP-4200 TH e confira se ela aparece em Configurações → Bluetooth e dispositivos → Impressoras e scanners.");
                } else {
                    const status = await statusImpressoras(lista.map(d => d.nome));
                    const usada = await escolherImpressora(true).catch(() => "");
                    const copias = lista.filter(d => /\((c[oó]pia|copy)\b/i.test(d.nome));
                    const ruim = /offline|indispon|erro|sem papel|enroscado|pausada|tampa|aten/i.test(status[usada] || "");
                    passo(ruim || avisoImpressora ? false : (copias.length ? null : true), "Impressoras",
                        lista.map(d => [d.nome, d.driver, d.porta, status[d.nome], d.padrao ? "padrão do Windows" : "", d.nome === usada ? "← usada nas notinhas" : ""]
                            .filter(Boolean).join(" · ")).join("\n"),
                        [avisoImpressora,
                         ruim ? `A impressora usada está ${status[usada]}: ligue/reconecte ou escolha outra acima.` : "",
                         copias.length ? "Há impressoras \"(Cópia)\": depois de trocar a placa-mãe o Windows cria uma nova e a antiga para de funcionar. Imprima o teste em cada uma, fique com a que imprime e remova a outra no Windows." : ""]
                            .filter(Boolean).join(" "));
                }
            } catch (erro) {
                passo(false, "Impressoras", "Não consegui listar.", (await explicar(erro, false)).message);
            }
        }

        // 6. Fila
        const pendentes = fila().length;
        passo(pendentes ? null : true, "Fila de notinhas",
            pendentes ? `${pendentes} esperando a impressora.` : "Nenhuma pendente.",
            pendentes ? "Elas saem sozinhas assim que a impressora responder." : "");
        return passos;
    }

    function escaparHtml(t) {
        return String(t ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    }

    async function mostrarDiagnostico(lista) {
        lista.innerHTML = '<li class="text-gray-400 font-semibold">Verificando...</li>';
        const passos = await diagnosticar();
        const icone = ok => ok === true
            ? '<span class="w-5 h-5 shrink-0 rounded-full grid place-items-center text-[10px] text-white" style="background:#16a34a"><i class="fas fa-check"></i></span>'
            : ok === false
                ? '<span class="w-5 h-5 shrink-0 rounded-full grid place-items-center text-[10px] text-white" style="background:#dc2626"><i class="fas fa-xmark"></i></span>'
                : '<span class="w-5 h-5 shrink-0 rounded-full grid place-items-center text-[10px] text-white" style="background:#d97706"><i class="fas fa-exclamation"></i></span>';
        lista.innerHTML = passos.map(p => `
            <li class="flex gap-2 items-start">
                ${icone(p.ok)}
                <div class="min-w-0">
                    <b class="block">${escaparHtml(p.titulo)}</b>
                    <span class="block whitespace-pre-line break-words">${escaparHtml(p.detalhe)}</span>
                    ${p.dica ? `<span class="block mt-0.5 text-gray-500 break-words">${escaparHtml(p.dica)}</span>` : ""}
                </div>
            </li>`).join("");
        return passos;
    }

    /* ------------------------------------- janela de configuração */
    async function abrirConfiguracao() {
        document.getElementById("cf-config-impressora")?.remove();
        const c = config();
        const fundo = document.createElement("div");
        fundo.id = "cf-config-impressora";
        fundo.className = "fixed inset-0 z-[200] flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm";
        fundo.innerHTML = `
            <div class="w-full max-w-lg max-h-[92vh] overflow-y-auto rounded-[2rem] shadow-2xl p-6 space-y-4" style="background: var(--cf-superficie, #fff); color: var(--cf-texto, #111)">
                <div class="flex items-center justify-between">
                    <h3 class="text-lg font-black flex items-center gap-2"><i class="fas fa-print" style="color: var(--cf-marca, #e3353d)"></i> Impressora</h3>
                    <button type="button" data-fechar class="w-9 h-9 rounded-full bg-gray-100 text-gray-500" aria-label="Fechar"><i class="fas fa-times"></i></button>
                </div>
                <label class="block">
                    <span class="block text-[11px] font-black uppercase tracking-wide text-gray-500 mb-1">Impressora</span>
                    <select data-campo="impressora" class="w-full border rounded-xl px-3 py-2.5 text-sm font-semibold">
                        <option value="">Procurando impressoras...</option>
                    </select>
                </label>
                <div class="grid grid-cols-2 gap-3">
                    <label class="block">
                        <span class="block text-[11px] font-black uppercase tracking-wide text-gray-500 mb-1">Papel</span>
                        <select data-campo="colunas" class="w-full border rounded-xl px-3 py-2.5 text-sm font-semibold">
                            <option value="48" ${c.colunas === 48 ? "selected" : ""}>80 mm (48 colunas)</option>
                            <option value="32" ${c.colunas === 32 ? "selected" : ""}>58 mm (32 colunas)</option>
                        </select>
                    </label>
                    <label class="block">
                        <span class="block text-[11px] font-black uppercase tracking-wide text-gray-500 mb-1">Vias</span>
                        <select data-campo="vias" class="w-full border rounded-xl px-3 py-2.5 text-sm font-semibold">
                            <option value="ambas" ${c.vias === "ambas" ? "selected" : ""}>Balcão + cozinha</option>
                            <option value="balcao" ${c.vias === "balcao" ? "selected" : ""}>Só balcão</option>
                            <option value="cozinha" ${c.vias === "cozinha" ? "selected" : ""}>Só cozinha</option>
                        </select>
                    </label>
                </div>
                <p data-status class="text-xs font-semibold text-gray-500 min-h-[1rem]"></p>
                <div class="grid grid-cols-2 gap-2">
                    <button type="button" data-teste class="rounded-xl py-3 font-black text-sm bg-gray-100 text-gray-700">Imprimir teste</button>
                    <button type="button" data-salvar class="rounded-xl py-3 font-black text-sm text-white" style="background: var(--cf-marca, #e3353d)">Salvar</button>
                </div>
                <p class="text-[11px] text-gray-400">Pendentes na fila: <b>${fila().length}</b>. As notinhas pendentes saem sozinhas quando a impressora responde.</p>
                <div class="rounded-2xl border p-4 space-y-3">
                    <div class="flex items-center justify-between gap-2">
                        <span class="text-[11px] font-black uppercase tracking-wide text-gray-500">Diagnóstico da impressão</span>
                        <button type="button" data-diagnosticar class="text-xs font-black underline" style="color: var(--cf-marca, #e3353d)">Verificar de novo</button>
                    </div>
                    <ul data-passos class="space-y-3 text-xs"></ul>
                    <a href="/api/qz/certificado/?baixar=1" download="override.crt"
                       class="flex items-center justify-center gap-2 rounded-xl py-2.5 text-xs font-black bg-gray-100 text-gray-700">
                        <i class="fas fa-download"></i> Baixar certificado do site (override.crt)
                    </a>
                    <p class="text-[11px] text-gray-400">Instale-o no PC do caixa com <b>qz\\configurar_caixa.bat</b> (ou copie para C:\\Program Files\\QZ Tray\\override.crt e reinicie o QZ).</p>
                </div>
            </div>`;
        document.body.appendChild(fundo);
        const sel = fundo.querySelector('[data-campo="impressora"]');
        const status = fundo.querySelector("[data-status]");
        const fechar = () => fundo.remove();
        fundo.addEventListener("click", e => { if (e.target === fundo || e.target.closest("[data-fechar]")) fechar(); });
        const valores = () => ({
            impressora: sel.value,
            colunas: Number(fundo.querySelector('[data-campo="colunas"]').value),
            vias: fundo.querySelector('[data-campo="vias"]').value
        });
        fundo.querySelector("[data-salvar]").addEventListener("click", () => {
            salvarConfig(valores());
            fechar();
            processar();
        });
        const passos = fundo.querySelector("[data-passos]");
        fundo.querySelector("[data-diagnosticar]").addEventListener("click", () => mostrarDiagnostico(passos));
        fundo.querySelector("[data-teste]").addEventListener("click", async () => {
            salvarConfig(valores());
            status.textContent = "Imprimindo teste...";
            try {
                const nome = await testar();
                status.textContent = `Teste enviado para ${nome}.`;
            } catch (erro) {
                status.textContent = erro.message;
            }
        });
        try {
            const lista = await listarImpressoras();
            // também avisa se a impressora salva sumiu (avisoImpressora)
            const escolhida = await escolherImpressora(true).catch(() => "");
            const atual = c.impressora || escolhida;
            sel.innerHTML = '<option value="">Automática (procura a térmica)</option>' +
                lista.map(n => `<option ${n === atual ? "selected" : ""}>${escaparHtml(n)}</option>`).join("");
            status.textContent = `${lista.length} impressora(s) encontrada(s).` + (avisoImpressora ? " " + avisoImpressora : "");
        } catch (erro) {
            sel.innerHTML = '<option value="">QZ Tray não conectado</option>';
            status.textContent = erro.message;
        }
        mostrarDiagnostico(passos);
    }

    window.Impressora = {
        abrirConfiguracao,
        imprimir,
        imprimirAgora,
        processar,
        conectar,
        listarImpressoras,
        escolherImpressora,
        testar,
        diagnosticar,
        config,
        salvarConfig,
        ultimoPedido,
        pendentes: () => fila().length,
        gerarBalcao,
        gerarCozinha,
        normalizarItens,
        normalizarPedido,
        validar,
        aoMudar: fn => { ouvintes.add(fn); return () => ouvintes.delete(fn); }
    };

    // Ao abrir a página, o que ficou pendente de antes sai primeiro.
    if (fila().length) setTimeout(processar, 1500);
})();
