/**
 * Deskmate 插件接口 1.8.0 类型定义与连接桥。
 * 形状严格对齐 Deskmate 仓库 server/src/plugins/sdk-types.ts。
 */

                                                               

                        
                           
                 
                               
 

                        
                
                 
                                   
                             
 

                                 
               
                                             
                
                   
 

                                   
                            
                     
 

                                                
                     
                                                                   
  

                           
                                  
                                                                      

                                        
                  
                
              
                            
                             
                    
                                              
                          
 

                                
               
                   
                 
                    
                  
                  
 

                                      
               
                    
            
            
                                                                     
 

                                  
           
                 
                  
                      
                   
                    
    
                               
 

                                  
              
                    
                 
                
               
                  
 

                               
               
                  
              
                    
                 
                  
                 
                   
 

                                    
               
                
                  
                    
                
                  
                    
 

                                 
              
              
               
                  
 

                                   
               
                    
                       
                         
 

                                   
             
               
 

                               
                                          
                                             
                                                                                           
                                                                   
                                                                                            
                                                    
                                                                             
 

                                  
                                                
                                                    
                                                                                             
                                                 
                                                           
                                                      
                                                                                     
       
                    
                 
                                
                                                    
 

/** 「打开」的目标（插件接口 1.8）：路径是项目内相对路径 */
                        
                                                                  
                                                      
                                                    
                                                      

/** 宿主交给页面的一次「打开」。follow 是 agent 干活时顺带碰到的：跟不跟由页面定 */
                            
                     
                                      
 

                               
                                                
 

                                 
               
                 
                      
                                        
                                        
                                                                  
 

                                
                                                               
                                                                                                          
                          
                                                     
                                                              
                                                         
                                                                    
             
                     
         
                    
              
                      
                     
                   
                             
                     
                                                  
      
    
                          
                       
       
                       
                               
                                                             
                                                    
    
             
                  
                                                                         
                                                       
    
         
                                                            
                                            
                                                        
                                        
                                                      
    
           
                                          
    
                                                         
                             
                                                  
 

                               
                
                   
                                   
 

/** 宿主返回「项目未授权」（40303 / err.workspace.notGranted）。 */
export function isNotGrantedError(err         )          {
  if (!err || typeof err !== "object") return false;
  const e = err                ;
  return e.code === 40303 || e.message === "err.workspace.notGranted";
}

/** 宿主返回「不是 Git 仓库或位于子目录」（42205 / err.git.notRepo）。 */
export function isNotGitRepoError(err         )          {
  if (!err || typeof err !== "object") return false;
  const e = err                ;
  return e.code === 42205 || e.message === "err.git.notRepo";
}

/** 宿主返回「超出体积上限」（41300 / err.request.tooLarge）。 */
export function isTooLargeError(err         )          {
  if (!err || typeof err !== "object") return false;
  const e = err                ;
  return e.code === 41300 || e.message === "err.request.tooLarge";
}

/** 宿主返回「路径不存在」（40408 / err.workspace.notFound）。 */
export function isNotFoundError(err         )          {
  if (!err || typeof err !== "object") return false;
  const e = err                ;
  return e.code === 40408 || e.message === "err.workspace.notFound";
}

                  
                                                          
  

/**
 * 连接宿主 SDK。
 * 在真实 Deskmate 中加载 /__deskmate/sdk.js；
 * 在本地 dev/preview.html 中只读取本窗口 globalThis 注入的 __DESKMATE_DEV_CONNECT__（绝不跨源读 parent）。
 */
export async function connect()                         {
  const g = globalThis                        ;
  if (typeof g.__DESKMATE_DEV_CONNECT__ === "function") {
    return g.__DESKMATE_DEV_CONNECT__();
  }
  const url = "/__deskmate/sdk.js";
  const sdk = (await import(url))                                         ;
  return sdk.connect();
}
